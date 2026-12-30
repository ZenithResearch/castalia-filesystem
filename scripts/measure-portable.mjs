import { memory } from "../portable/memory.mjs";
import { sqlite } from "../portable/sqlite.mjs";
import { host } from "../portable/storage.mjs";
import { check } from "../portable/model.mjs";

// Run in a fresh process per backend and size for separate peak RSS figures.
const [name, count] = process.argv.slice(2);
const backend = { memory, sqlite }[name];
const rows = Number(count);
check(
  ["memory", "sqlite"].includes(name) && Number.isSafeInteger(rows) && rows > 0,
);
let bytesWritten = 0,
  calls = 0;
const root = host(
  () => {
    const store = backend();
    return {
      ...store,
      put(row, staged) {
        const { payload, ...metadata } = row;
        bytesWritten +=
          payload.length + Buffer.byteLength(JSON.stringify(metadata));
        calls++;
        store.put(row, staged);
      },
    };
  },
  () => true,
);
const workspace = root.createWorkspace("bench:one");
const record = {
  id: "0",
  payload: new Uint8Array(32),
  links: [],
  contents: [],
};
for (let i = 0; i < rows; i++)
  await workspace.write({ ...record, id: String(i) }, { expected: null });
const start = performance.now();
const first = workspace.list();
const firstPageMs = Number((performance.now() - start).toFixed(3));
const expected = workspace.read("0").revision;
bytesWritten = 0;
calls = 0;
record.payload[0] = 1;
await workspace.write(record, { expected });
check(calls === 1);
console.log(
  JSON.stringify({
    backend: name,
    rows,
    firstPage: first.rows.length,
    firstPageMs,
    peakKiB: process.resourceUsage().maxRSS,
    logicalBytesRewritten: bytesWritten,
  }),
);
root.close();
