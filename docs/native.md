# Machine code without a disassembler

`re_native` reads the code of a program, library or object file with ReversePort's own disassembler. Nothing has to be
installed: no Ghidra, no IDA, no Java. It lists instructions with everything it can name filled in. It does not write
pseudocode; for that the [deep-analysis engine](getting-started/cli.md) drives your own Ghidra, IDA or Hopper.

| Reads      |                                                                                                                          |
| ---------- | ------------------------------------------------------------------------------------------------------------------------ |
| Processors | x86, x86-64, ARM64, MIPS (32-bit)                                                                                        |
| Files      | ELF, PE (`.exe`, `.dll`), Mach-O (also universal), `.o` and `.obj`                                                       |
| Functions  | From symbols, the unwind table (`.eh_frame`, `.pdata`, `LC_FUNCTION_STARTS`) and call targets, so also in stripped files |

## Find the code behind something you can see

Most release builds have no function names. Start from a text on the screen, a file name or a system call:

```bash
reverseport native game --action uses --match "too many"     # → in sub_11e0, uses "too many enemies", at 0x1270
reverseport native game sub_11e0
```

```text
  11e0  endbr64
  11e4  sub rsp, 0x8
  11e8  movsxd rax, DWORD PTR [0x4040]
  11ef  cmp eax, 0x1f
  11f2  jg loc_1270
  …
  1232  mov DWORD PTR [rdx+0xc], 0x64
  …
  1257  call __snprintf_chk
  …
loc_1270:
  1270  lea rdi, [0x2014]   ; "too many enemies"
  1277  call puts
  127c  mov eax, 0xffffffff
  1281  jmp loc_126b
```

Texts, floating-point constants (`; 0.5f`), imports and known names stand next to the instruction that uses them. The
answer also has the callers, the calls, the number of blocks and loops, and all texts and constants in one list.

| `action`             | Answers                                                                                   |
| -------------------- | ----------------------------------------------------------------------------------------- |
| `overview` (default) | Format, number of functions and how they were found, imports, the largest functions       |
| `functions`          | The list; `match` filters by name, `sort: "size"` puts the largest first                  |
| `function`           | One annotated listing, in pages                                                           |
| `uses`               | Who uses a text, an import, a name or an address                                          |
| `similar`            | Functions with nearly the same instructions, in this file or in another build (`against`) |
| `rank`               | Functions from easy to hard, by length, branches, loops and calls                         |

`similar` with `against` carries names to a new version: a function that is already known in the old build points at the
same function in the new one.

## How it was measured

Every instruction was compared with `objdump`:

| File               | Instructions | Same text                                                    |
| ------------------ | -----------: | ------------------------------------------------------------ |
| bash (x86-64)      |      240,117 | 100%                                                         |
| libstdc++ (x86-64) |      319,798 | 100%                                                         |
| libc (x86-64)      |      385,112 | 99.71%, no wrong lengths; the rest are AVX-512 names         |
| libtsan (ARM64)    |      328,826 | 99.91%; the rest is `#-0x1` against `#0xffffffffffffffff`    |
| libc (ARM64)       |      289,269 | 99.14%; 306 SVE and memory-tagging instructions have no name |
| libm (MIPS)        |       52,313 | 99.56%; the rest is the notation of `cfc1`, `ctc1` and `teq` |

The test suite repeats the first row on Linux. The Node.js program itself, 94,265 functions and 10.6 million
instructions, is searched in about 10 seconds.

## Limits

- An instruction it cannot name is shown as `evex_…` or `.inst` and counted in `undecoded`; it is never given a wrong name
  on purpose.
- 32-bit Windows programs without symbols have no unwind table. Functions that are only reached through a pointer can be
  missing there: in one test program 118 of 139 were found.
- Packed or encrypted code is not unpacked. `re_binary` names the packer.
- 32-bit ARM, RISC-V and PowerPC files list their functions only; Ghidra through the engine reads those.
