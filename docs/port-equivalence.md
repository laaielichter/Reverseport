# Does the port give the same results?

A port can compile, pass its tests and still behave differently. `10 / 3` is `3` in GDScript and `3.33` in JavaScript.
`-3 % 7` is `4` in Python and `-3` in C#. `Mathf.Lerp` in Unity stops at the end value, `lerp` in Godot does not. No
compiler warns about this. `port_equiv` finds these places, tests one function on both sides, and explains what differs.

## The three steps

```bash
reverseport equiv ./src/damage.py --to javascript
reverseport equiv ./src/damage.py --action inputs --function score --to javascript --target ./web/damage.mjs
# run the two runners it wrote, then:
reverseport equiv --action compare --id <id>
```

| Step                       | What you get                                                                                                                           |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `action:"traps"` (default) | The lines whose operation gives another result in the target, with what each side does and what to write instead                       |
| `action:"inputs"`          | Test inputs from both sides of every constant in the function and the edges of each type, plus one runner for each side                |
| `action:"compare"`         | Same or different, the smallest failing input, a rule that separates failing inputs from passing ones, and the likely cause with a fix |

`port_unit` shows the traps of each file it hands out, so an agent sees them while it writes the port.

## A real run

This Python function was ported to JavaScript line by line. Both versions run without an error.

```python
def score(base: int, armor: int, crit: float) -> int:
    cut = base // 3
    wrapped = (base - 10) % 7
    if crit > 0.5:
        cut = round(crit * 5)
    return cut - armor + wrapped
```

```js
export function score(base, armor, crit) {
  let cut = Math.trunc(base / 3);
  const wrapped = (base - 10) % 7;
  if (crit > 0.5) cut = Math.round(crit * 5);
  return cut - armor + wrapped;
}
```

`compare` on 200 inputs, shortened:

```json
{
  "verdict": "different",
  "same": 47,
  "different": 153,
  "smallest": {
    "input": { "base": 0, "armor": 1, "crit": 0 },
    "original": 3,
    "port": -4
  },
  "likelyCauses": [
    {
      "cause": "modulo-sign",
      "explains": 120,
      "of": 153,
      "use": "((a % b) + b) % b"
    },
    {
      "cause": "round-half",
      "explains": 4,
      "of": 153,
      "use": "Math.abs(x % 1) === 0.5 ? 2 * Math.round(x / 2) : Math.round(x)"
    }
  ]
}
```

With the replacements that `traps` gave for the three lines, all 200 inputs give the same result.

## Languages

GDScript, Godot C#, Unity C#, JavaScript and TypeScript, Python, and C++ (including Unreal). There are runners for all
of these except C++; for C++ you get the traps and the inputs.

The table holds 19 differences, each with a link to the documentation it comes from: whole-number division, remainder of
negative numbers, rounding of .5, the sign of zero, `Lerp` and `InverseLerp`, `smoothstep` argument order, random ranges,
integer size, empty lists as conditions, comparing lists, vectors that are values in one language and references in
another, `a || b`, functions that capture a loop variable, sorting numbers as text, the order of equal items, `substring`
arguments and numbers as text.

## Limits

- ReversePort never runs your code. It writes the runners; you or your agent start them.
- `same_for_these_inputs` is a test result, not a proof. It covers one function with these inputs, without engine state,
  timing or random numbers. For movement and state over time, use `port_trace`.
- A likely cause fits the numbers and the source. It is not proof either.
- Traps are found by reading the source, without a compiler. A type that is not visible in the file can hide one, and a
  line can be listed that is harmless in your program.
- The JavaScript and Python facts and runners are executed in the test suite. The GDScript and C# facts come from the
  engines' documentation, and those runners are checked as text only: they have not been run in Godot or Unity by the
  test suite.
