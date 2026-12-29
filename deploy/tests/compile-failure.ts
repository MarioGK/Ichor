/** Which build output names a fault in the source, and which could be the fault of a tool or a machine. */
import assert from "node:assert/strict"
import { sourceErrors } from "../../src/compile-failure.ts"

const a = "src/A.cs(4,9): error CS0103: The name 'x' does not exist [/w/A.csproj]", b = "src/B.cs(7,1): error CS1002: ; expected [/w/B.csproj]"
const long = a + " and input".repeat(25)
assert(sourceErrors(`${long.slice(0, 200)}\n${long}\n    1 Error(s)`))
assert(!sourceErrors(`${long.slice(0, 199)}\n${long}\n    1 Error(s)`))
const end = (n: number) => `    0 Warning(s)\n    ${n} Error(s)`
for (const text of [`${a}\nBuild FAILED.\n${a}\n${end(1)}`, `${a}\n${b}\n${end(2)}`, `${a}\nBuild failed with 1 error(s) in 4.1s`,
  `src/A.cs(4,9,4,12): error CA2000: Dispose it\n${end(1)}`]) assert(sourceErrors(text), text)
for (const text of ["", a, end(1),
  `${a}\n${a.replace("A.cs", "B.cs")}\n${end(1)}`, `${a}\n${end(1)}\n${end(1)}`, `${end(1)}\n${a}`,
  ...[".targets", ".csproj", ".dll", ".g", ".txt"].map(ext => `${a.replace(".cs(", ext + "(")}\n${end(1)}`),
  ...["CS0006", "CS0016", "CS2001", "NU1301", "MSB6006"].map(code => `${a.replace("CS0103", code)}\n${end(1)}`),
  ...["0,2", "1,0", "2,-1"].map(position => `${a.replace("4,9", position)}\n${end(1)}`), `${a}\n${end(0)}`, `${a}\n${end(2)}`, `${a}\n${b}\n${end(1)}`,
  `CSC : error CS0006: Metadata file 'x.dll' could not be found\n${end(1)}`,
  `CSC : error CS0016: Could not write to output file\n${a}\n${end(1)}`,
  `/sdk/Csc.targets(84,5): error MSB6006: "csc" exited with code 137.\n${end(1)}`,
  `A.csproj : error NU1301: Unable to load the service index\n${a}\n${end(1)}`,
  `${a}\n${end(1)}\nKilled`, `${a}\n${end(1)}\nNo space left on device`, `${a}\n${end(1)}\nbash: dotnet: command not found`,
  `warning MSB3245: Could not resolve this reference\n${a}\n${end(1)}`, `Timed out waiting for: restore\n${a}\n${end(1)}`,
  `error: the machine stopped\n${a}\n${end(1)}`]) assert(!sourceErrors(text), text)
console.log("Only a finished compiler that shows every error at its place in the source counts.")
