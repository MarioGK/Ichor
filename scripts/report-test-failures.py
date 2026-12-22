#!/usr/bin/env python3
"""Turn failed tests in .trx files into GitHub annotations.

CI job logs need a signed-in reader. Annotations of a public repository do not,
so this is how the Noe bot sees why a commit it published failed.
"""

import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

NS = {"t": "http://microsoft.com/schemas/VisualStudio/TeamTest/2010"}
FRAME = re.compile(r" in (?P<file>.+?):line (?P<line>\d+)")
MAX_FAILURES = 10  # GitHub shows at most 10 errors for one step.
MAX_MESSAGE = 1500


def escape(text: str, is_property: bool = False) -> str:
    text = text.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")
    return text.replace(":", "%3A").replace(",", "%2C") if is_property else text


def location(stack: str, root: Path) -> str:
    for frame in FRAME.finditer(stack):
        path = Path(frame["file"])
        if path.is_relative_to(root):
            return f"file={escape(str(path.relative_to(root)), True)},line={frame['line']},"
    return ""


def main() -> int:
    root = Path(sys.argv[1] if len(sys.argv) > 1 else ".").resolve()
    failures = []
    for trx in sorted(root.glob("tests/**/TestResults/*.trx")):
        for result in ET.parse(trx).getroot().iterfind(".//t:UnitTestResult[@outcome='Failed']", NS):
            message = result.findtext(".//t:ErrorInfo/t:Message", "", NS).strip()
            stack = result.findtext(".//t:ErrorInfo/t:StackTrace", "", NS)
            failures.append((result.get("testName", "test"), message[:MAX_MESSAGE], stack))
    for name, message, stack in failures[:MAX_FAILURES]:
        print(f"::error {location(stack, root)}title={escape(name, True)}::{escape(name + chr(10) + message)}")
    print(f"{len(failures)} failed tests")
    return 0


if __name__ == "__main__":
    sys.exit(main())
