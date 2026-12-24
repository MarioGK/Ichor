# Faults of the Blood compiler that Ichor works around

A build that fails although `blood check` is clean is a fault of the compiler, not of Ichor. Write it down here with a small
program that shows it, so that it can be reported and the way around it can go away again.

## An enum with too many cases and fields has no JSON

Blood 0.0.19 on Linux x86_64. `blood check` is clean, and `blood build` ends with `error: inconsistent unit input for 8:1`. The
number is another one in every program, and no file or line is named.

It happens to an enum with `@derive(std.Json)` when **three times its cases that have fields, plus all their fields, is more than
150**. Cases without fields do not count. Measured with `Case { a: str, … }`, once each:

| Fields in each case | Builds with | Fails with |
|---|---|---|
| 0 | 96 cases | not reached |
| 1 | 32 cases (128) | 38 cases (152) |
| 2 | 30 cases (150) | 31 cases (155) |
| 3 | 25 cases (150) | 26 cases (156) |

```blood
namespace app

@derive(std.Json)
pub enum Many {
    C0 { a: str, b: str },
    // C1 to C29 are the same. With C30 the build fails.
}

pub fn main() -> u8 {
    provide { std.sys.Host } {
        let x: Many = .C0 { a: "x", b: "y" }
        std.sys.Stdio.eprintln(std.json.encode(x))
    }
    0
}
```

What we expect: the build works, or `blood check` refuses the enum with its name and the limit.

In Ichor this is about `wire.Question` and `wire.AgentTask`. On 2026-12-24 they stood at 148 and 144. A new question for a server
goes into a group of its own, such as `ProgramTask` or `ProjectWork`, and whoever changes them builds the agent and the brain
before landing.
