// Usage: node tests/s16/collections.mjs <records> <pins> <directory|sqlite|legacy-sqlite|memory>
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { host, transfer } from "../../portable/storage.mjs";
import { largeStore } from "../../portable/large.mjs";
import { memory } from "../../portable/memory.mjs";
import { sqlite } from "../../portable/sqlite.mjs";
import { projection, discover } from "../../interoperability/index.mjs";

const now = () => performance.now();
export async function collections(n, pins, kind) {
  assert(
    Number.isInteger(n) &&
      n >= 1 &&
      n <= 100000 &&
      Number.isInteger(pins) &&
      pins > 0 &&
      pins <= 1000000,
  );
  const report = {
    n,
    pins,
    kind,
    node: process.version,
    initialRSS: process.memoryUsage.rss(),
  };
  const dir = mkdtempSync(join(tmpdir(), "pages-"));
  const backend =
    kind === "memory"
      ? memory
      : kind === "legacy-sqlite"
        ? sqlite
        : largeStore(dir, kind, { nonPrivate: true });
  const persistent = !!backend.reopen;
  const disk = () =>
    readdirSync(dir).reduce(
      (a, f) => a + statSync(join(dir, f)).blocks * 512,
      0,
    );
  const workspace = "w",
    key = (i) => "k" + String(i).padStart(7, "0"),
    entry = (row) => ({ workspace, id: row.id, revision: row.revision });
  let epoch = 1,
    checks = 0,
    root;
  const make = () =>
    host(
      backend,
      (_w, op, id) => {
        checks++;
        return id !== "hidden";
      },
      () => epoch,
    );
  try {
    root = make();
    let h = root.createWorkspace(workspace);
    const item = { payload: Uint8Array.of(42), links: [], contents: [] };
    let start = now();
    for (let i = 0; i < n; i++)
      await h.write({ ...item, id: key(i) }, { expected: null });
    report.insertMs = now() - start;
    if (persistent) {
      root.close();
      report.dataBytes = disk();
      start = now();
      root = make();
      h = root.openWorkspace(workspace);
      report.reopenMs = now() - start;
    }
    start = now();
    const middle = h.read(key(n >> 1));
    report.firstLookupMs = now() - start;
    start = now();
    for (let i = 0; i < 1000; i++) h.read(key((i * 7919) % n));
    report.lookup1000Ms = now() - start;
    const stale = h.list({ size: 1 }).next;
    start = now();
    const saved = await h.write(
      { ...item, id: middle.id, links: [entry(h.read(key(0)))] },
      { expected: middle.revision },
    );
    report.updateMs = now() - start;
    assert.throws(() => h.list({ size: 1, cursor: stale }), { code: "stale" });
    assert.equal(h.resolve(entry(saved)).revision, saved.revision);
    const checksBefore = checks;
    start = now();
    let cursor,
      total = 0;
    do {
      const page = h.list({ cursor });
      if (!cursor) report.firstPageMs = now() - start;
      for (const row of page.rows) assert.equal(row.id, key(total++));
      cursor = page.next;
    } while (cursor);
    assert.equal(total, n);
    report.listMs = now() - start;
    report.listChecks = checks - checksBefore;
    const scope = { audience: "peer", scope: "read" };
    start = now();
    for (let i = 0; i < pins; i += 128) {
      const entries = Array.from({ length: Math.min(pins - i, 128) }, (_, j) =>
        entry(h.read(key((i + j) % n))),
      );
      await h.write(projection("p" + i, { ...scope, expires: 100, entries }), {
        expected: null,
      });
    }
    report.indexBuildMs = now() - start;
    start = now();
    let count = 0,
      resolved = 0,
      last;
    for (let i = 0; i < pins; i += 128) {
      const selected = entry(h.read("p" + i));
      const view = discover(
        h,
        { ...scope, root: selected },
        {
          generation: () => epoch,
          now: () => 10,
          authorized: (r) =>
            r.workspace === workspace &&
            r.id === selected.id &&
            r.revision === selected.revision &&
            r.scope === scope.scope &&
            r.audience === scope.audience,
          target: (w) => (w === workspace ? h : undefined),
        },
      );
      let page;
      do {
        page = view.page({ size: 32, cursor: page?.next });
        for (const row of page.rows)
          assert.equal(row.entry.id, key(count++ % n));
        if (!page.next) {
          assert.equal(
            view.resolve(page.rows[0].token).id,
            page.rows[0].entry.id,
          );
          resolved++;
        }
      } while (page.next);
      if (i + 128 < pins) view.close();
      last = view;
    }
    report.indexReadMs = now() - start;
    report.resolved = resolved;
    assert.equal(count, pins);
    if (persistent) {
      const target = mkdtempSync(join(tmpdir(), "move-"));
      try {
        const other = largeStore(
          target,
          kind === "directory" ? "sqlite" : "directory",
          { nonPrivate: true },
        );
        start = now();
        const copy = await transfer(h, other, () => true);
        report.transferMs = now() - start;
        copy.close();
        const reopened = host(other, () => true);
        try {
          const y = reopened.openWorkspace(workspace);
          assert.deepEqual(y.read(middle.id), h.read(middle.id));
          assert.deepEqual(y.read("p0"), h.read("p0"));
        } finally {
          reopened.close();
        }
      } finally {
        rmSync(target, { recursive: true, force: true });
      }
    }
    epoch++;
    assert.throws(() => last.page(), { code: "unavailable" });
    root.close();
    if (persistent) report.totalBytes = disk();
    report.peakRSS = process.resourceUsage().maxRSS * 1024;
    report.growthRSS = report.peakRSS - report.initialRSS;
    report.checks = checks;
    return report;
  } finally {
    root?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
if (import.meta.main)
  console.log(
    JSON.stringify(
      await collections(
        Number(process.argv[2]),
        Number(process.argv[3]),
        process.argv[4],
      ),
    ),
  );
