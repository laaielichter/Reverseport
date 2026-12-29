# .NET and Unity Mono back to C#

`re_csharp` turns .NET assemblies into C# source. It is written in plain JavaScript inside ReversePort: no .NET SDK, no
ILSpy, no Unity and no deep-analysis engine. It works right after `npx reverseport setup` or a `git clone`, on Windows,
macOS and Linux.

```bash
reverseport csharp "MyGame"                                  # a Unity build folder: finds Assembly-CSharp.dll
reverseport csharp Assembly-CSharp.dll Player                # one type
reverseport csharp Assembly-CSharp.dll Player --member Hit   # one method
reverseport csharp Assembly-CSharp.dll --action uses --match "PlayerPrefs"
reverseport csharp Assembly-CSharp.dll --action export --out ./mygame-source
```

An agent calls the same tool as `re_csharp`:

| `action`          | Answers                                                                                                         |
| ----------------- | --------------------------------------------------------------------------------------------------------------- |
| `types` (default) | Every type, with the Unity class a script derives from. `match` filters                                         |
| `source`          | The C# of one type, or one member of it, in pages of lines                                                      |
| `uses`            | Which methods call, read or write a name, or hold a text. Closures and coroutines count as the method you wrote |
| `export`          | One `.cs` file per type in a new folder, ready for `re_graph`, `re_symbols` and `port_plan`                     |

`re_investigate` on a Unity Mono build does the export by itself and continues with the dependency graph of the C#.

## What comes back

Coroutines, `async` methods, lambdas and local functions, LINQ calls, properties, events, operators, `switch` on numbers
and texts, `foreach`, `using`, `lock`, exception filters, field and collection initialisers. This coroutine:

```csharp
public IEnumerator Fire(int shots, float delay)
{
    for (int i = 0; i < shots; i++) { log.Append("shot" + i + ";"); if (health <= 0) yield break; yield return delay * i; }
    yield return null; timer += 1f;
    …
```

is a hidden class with a state machine in the assembly. It comes back as:

```csharp
public IEnumerator Fire(int shots, float delay)
{
    for (int i = 0; i < shots; i++)
    {
        log.Append("shot" + i + ";");
        if (health <= 0)
        {
            yield break;
        }
        yield return delay * (float)i;
    }
    yield return null;
    timer++;
    …
```

## Never a guess

Each answer has a `quality` field: how many methods became structured code, how many still hold a `goto`, and how many
could not be rebuilt. A method that could not be rebuilt keeps its IL as comments and throws
`NotImplementedException`, so it cannot pass as working code. A coroutine whose number of `yield` statements does not
agree with its state machine counts as not rebuilt too.

## How it was measured

"Looks right" is not a test, so the check is a round trip: compile, decompile, compile the result again, run both and
compare what they print.

| Input                                                                                                          | Result                                                                                                                        |
| -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Newtonsoft.Json from its repository, 2,991 methods                                                             | The decompiled source compiles without errors. 0 methods not rebuilt, 49 with a `goto`. 213 lines of test output are the same |
| [A test program](../port/test/fixtures/csharp/Sample.cs) with coroutines, `async`, closures, generics, structs | Same output for Roslyn Release, Roslyn Debug and the old Mono compiler of Unity 5 to 2017                                     |
| `System.Private.CoreLib` of .NET 10, 37,489 methods                                                            | 6 methods not rebuilt, 340 with a `goto`. Read only, not compiled again                                                       |

The test program goes through the round trip in the test suite, on every machine that has a .NET SDK.

## Limits

- Names of local variables are not in an assembly. They are made up from the type and use (`num`, `text`, `i`).
- Comments and formatting are gone; that is how compilers work.
- IL2CPP builds hold no IL. `re_il2cpp` reads their class and method names, and [`re_native`](native.md) the machine code.
- Obfuscated or encrypted code is not undone. Renamed classes stay renamed, and an encrypted assembly gives an error.
- References that are not next to the file (`refs` adds folders) leave some enum values as numbers; `notes` says so.
- Newer language features sometimes come back in an older form that does the same: a `switch` expression becomes a `switch`
  statement, a record becomes a class with its members.

Only decompile software you own or are allowed to analyse. See [RESPONSIBLE-USE.md](../RESPONSIBLE-USE.md).
