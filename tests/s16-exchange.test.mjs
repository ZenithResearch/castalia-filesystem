import test from "node:test";
import { measure } from "./s16/objects.mjs";

for (const kind of ["directory", "sqlite"]) {
  for (const size of [0, 65539, 4194305]) {
    test("S16 " + kind + " → peer → reopened origin, " + size + " bytes", () =>
      measure(size, kind),
    );
  }
}
