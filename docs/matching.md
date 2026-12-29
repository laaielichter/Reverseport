# Is it the same machine code?

Agents are good at saying "this matches". `re_match` checks it. Give it the original and what you compiled, and it
compares the machine code of one function, or of every function both files share. This is the core of matching
decompilation (N64, PS1, PC games), and it also tells you whether a clean-up of C code really changed nothing.

```bash
gcc -O2 -c spawn.c -o spawn.o
reverseport match game.o spawn.o spawn
```

```json
{
  "match": false,
  "score": 98.18,
  "instructions": {
    "original": 22,
    "yours": 22,
    "equal": 21,
    "equalFromStart": 9
  },
  "firstDifference": {
    "kind": "number",
    "at": "+0x27",
    "original": "mov DWORD PTR [rax+0xc], 0x64",
    "yours": "mov DWORD PTR [rax+0xc], 0x78"
  },
  "differences": { "number": 1 },
  "hints": [
    "A constant or field offset differs: check struct layouts, array sizes, element types and literals."
  ],
  "attempts": { "number": 3, "best": 98.18 }
}
```

`re_match` compiles and runs nothing. Build the candidate with the original compiler and flags. Both files can be object
files or linked programs, in any combination, for x86, x86-64, ARM64 and MIPS.

## What counts as equal

Addresses are taken out first: what a relocation or the linker fills in is not compared as bytes, but by what it points
at. A call must go to a function of the same name, and a text or floating-point constant must have the same content.
`match` is `true` only when every instruction agrees. When something could not be compared, because one file has no name
for it, `notCompared` and `otherPlace` say so.

| Kind                                | Usual cause in the source                                           |
| ----------------------------------- | ------------------------------------------------------------------- |
| `register`                          | The logic is right; order of declarations, temporaries, expressions |
| `stack`                             | Number, size or order of local variables                            |
| `number`                            | A literal, a field offset, an array size                            |
| `signedness`                        | `int` against `unsigned`, `char` and `short`                        |
| `order`                             | The same instructions in another order                              |
| `missing`, `extra`                  | A statement, check or call too few or too many                      |
| `symbol`                            | Another function, variable or text                                  |
| `instruction`, `branch`, `encoding` | Another operation, another block order, another assembler           |

## An honest log

Each attempt is kept in the workspace. That stops three things that people who let agents decompile whole games ran into
([one report](https://gambiconf.substack.com/p/can-llms-really-do-matching-decompilation),
[another](https://blog.chrislewis.au/the-long-tail-of-llm-assisted-decompilation/)):

- **Going in circles.** An attempt that compiles to the same code as an earlier one is reported with its number.
- **Not stopping.** After six attempts without a better score the answer says so, and points at `re_native` with
  `action: "similar"` for a function that already matches, or at the user.
- **A changed yardstick.** The original is remembered by its own bytes. When that file changes, the answer starts with a
  warning, also when the result is a match.

`log: false` leaves an attempt out.

## A whole file

Without `function` you get every function both files share: how many match, how many are missing and what is closest.
`re_native` with `action: "rank"` puts the unfinished ones from easy to hard.

## How it was measured

Lua was compiled for twelve combinations of processor and system (Linux, Windows and macOS formats; x86, x86-64, ARM64,
MIPS). Every function in the object files was compared with the same function in the linked program: 8,517 of 8,519
matched. The other two were rewritten by the linker itself.

The other direction matters more: a difference may not go unnoticed. 14,400 single bits were flipped in the code of those
object files. Every flip was reported, apart from the 614 that fell in a field the linker fills in.

## Limits

- Data is compared only where the code uses it directly: texts and constants. A changed table behind the same name is
  not seen; compare the data sections with `re_compare`.
- In a linked MIPS or ARM64 file, an address built from two instructions is worked out. With an object file on one side,
  the object file decides.
- A score shows direction, not distance: one wrong type can change half a function.
