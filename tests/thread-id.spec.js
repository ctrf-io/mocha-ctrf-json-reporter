import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { validateStrict } from "ctrf";

const root = fileURLToPath(new URL("../", import.meta.url));

// Every test records the worker it saw, so the report can be checked against it.
const fixture = `const { ctrf } = require(${JSON.stringify(path.join(root, "dist/index.cjs"))});
const worker = process.env.MOCHA_WORKER_ID;
describe('threads', () => {
  // Workers are reused, so undo the change below for the next file.
  after(() => { if (worker !== undefined) process.env.MOCHA_WORKER_ID = worker; });
  it('passed', () => { ctrf.extra({ worker }); process.env.MOCHA_WORKER_ID = 'changed'; });
  it('recovered', function () {
    this.retries(1);
    ctrf.extra({ worker });
    if (this.test.currentRetry() === 0) throw new Error('first attempt');
  });
  it('failed', function () {
    this.retries(1);
    ctrf.extra({ worker });
    throw new Error('every attempt');
  });
  it.skip('skipped', () => {});
  describe('hook', () => {
    before(() => { throw new Error('hook failure'); });
    it('unreached', () => {});
  });
});
`;

function run({ parallel, ...reporterOptions }) {
	const scratch = mkdtempSync(path.join(tmpdir(), "ctrf-mocha-thread-"));
	try {
		const files = ["first.cjs", "second.cjs", "third.cjs"];
		for (const file of files) writeFileSync(path.join(scratch, file), fixture);
		writeFileSync(
			path.join(scratch, "run.mjs"),
			`import Mocha from ${JSON.stringify(pathToFileURL(path.join(root, "node_modules/mocha/index.js")).href)};
import Reporter from ${JSON.stringify(pathToFileURL(path.join(root, "dist/index.js")).href)};
const mocha = new Mocha({ reporter: Reporter, parallel: ${parallel}, jobs: 2, reporterOptions: ${JSON.stringify({ ...reporterOptions, outputDir: scratch })} });
for (const file of ${JSON.stringify(files)}) mocha.addFile(file);
await mocha.loadFilesAsync();
mocha.run(failures => { process.exitCode = failures; });
`,
		);
		const env = { ...process.env };
		delete env.MOCHA_WORKER_ID;
		const child = spawnSync(process.execPath, ["run.mjs"], {
			cwd: scratch,
			env,
			encoding: "utf8",
			timeout: 25000,
		});
		assert.ifError(child.error);
		assert.equal(child.status, 6, `${child.stdout}\n${child.stderr}`);
		const report = JSON.parse(
			readFileSync(path.join(scratch, "ctrf-report.json")),
		);
		validateStrict(report, { specVersion: "0.3.0" });
		assert.equal(report.results.tests.length, 15);
		return report.results.tests;
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

function assertThreads(tests, prefix) {
	const workerOf = new Map(
		tests
			.filter((test) => test.extra?.worker !== undefined)
			.map((test) => [test.filePath, test.extra.worker]),
	);
	assert.equal(workerOf.size, 3);
	assert.deepEqual([...new Set(workerOf.values())].sort(), ["0", "1"]);
	for (const test of tests) {
		const expected = `${prefix}worker-${workerOf.get(test.filePath)}`;
		assert.equal(test.threadId, expected, test.name);
		assert.deepEqual(
			(test.retryAttempts ?? []).map((attempt) => attempt.threadId),
			Array(test.retries).fill(expected),
			test.name,
		);
	}
	assert.equal(tests.filter((test) => test.retries === 1).length, 6);
}

describe("threadId", function () {
	this.timeout(30000);

	it("names the parallel worker of each result and retry attempt", () => {
		assertThreads(run({ parallel: true }), "");
	});

	it("puts the shard label first", () => {
		assertThreads(run({ parallel: true, shardId: "2-of-4" }), "2-of-4/");
	});

	it("is omitted from serial runs", () => {
		for (const test of run({ parallel: false })) {
			assert.ok(!Object.hasOwn(test, "threadId"), test.name);
			for (const attempt of test.retryAttempts ?? [])
				assert.ok(!Object.hasOwn(attempt, "threadId"), test.name);
		}
	});
});
