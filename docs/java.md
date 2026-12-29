# Android and Java back to Java source

`re_java` turns the code of an Android app or a Java program back into Java. It is written in plain JavaScript inside
ReversePort: no Java, no JADX, no Android SDK and no deep-analysis engine. It works right after `npx reverseport setup`
or a `git clone`, on Windows, macOS and Linux.

```bash
reverseport java game.apk                                    # the app's own classes, and where it starts
reverseport java game.apk MainActivity                       # one type
reverseport java game.apk Player --member takeDamage         # one method
reverseport java game.apk --action uses --match "game over"  # which method holds this text?
reverseport java game.apk --action export --out ./game-java  # everything, one .java file per class
```

It reads `.apk`, `.xapk`, `.apks`, `.dex`, `.jar`, `.aar`, `.war`, `.class` and folders with class or DEX files. An
agent calls the same tool as `re_java`:

| `action`          | Answers                                                                                                   |
| ----------------- | --------------------------------------------------------------------------------------------------------- |
| `types` (default) | The app's own types, with the Android class each derives from. `match` filters                            |
| `source`          | The Java of one type, or one method of it, in pages of lines                                              |
| `uses`            | Which methods call, read or write a name, or hold a text. Code in a lambda counts as the method you wrote |
| `export`          | One `.java` file per type in a new folder, ready for `re_graph`, `re_symbols` and `port_plan`             |

Libraries that were packed into the app (androidx, Kotlin, advertising and analytics SDKs) are left out, so an agent
reads the app and not its dependencies. `libraries: true` adds them. `re_investigate` on an `.apk` does the export by
itself and scans the result.

## What comes back

Lambdas and method references, `enum` with bodies, inner and anonymous classes, records, generics, `switch` on numbers,
texts and enums, `for`, `for`-each, labelled loops, `finally`, `synchronized`, `assert`,
text joined with `+`, field initialisers and annotations. This enum:

```java
enum Mood {
    CALM(1) { @Override int act(int x) { return x + level; } },
    ANGRY(3) { @Override int act(int x) { return x * level; } },
    GONE(0);
    final int level;
    Mood(int level) { this.level = level; }
    int act(int x) { return -x; }
}
```

is three class files with a hidden array, hidden constructor parameters and generated methods. It comes back as one enum
with the two bodies in place.

A resource number keeps its name next to it: `setContentView(0x7f030000 /* R.layout.main_screen */)`. Kotlin comes back
as the Java it was compiled to.

When the logic is not in Java, `notes` says where it is: C# in a Unity or .NET app, `libil2cpp.so`, Dart in
`libapp.so`, a Godot project in `assets/`, or a React Native bundle.

## Never a guess

Each answer has a `quality` field with the number of methods and how many could not be rebuilt. A method that could not be
rebuilt keeps its bytecode as comments and throws, so it cannot pass as working code. A jump that Java has no word for
becomes a `while (true) switch` that does the same, with a comment that says so.

## How it was measured

"Looks right" is not a test, so the check is a round trip: compile, decompile, compile the result again, run both and
compare what they print.

| Input                                                                                         | Result                                                                                                                          |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| The ASM 9.7 library, 575 methods                                                              | Compiles again without errors. The rebuilt library rewrote 2,676 class files (9 MB), byte for byte the same as the original did |
| [A test program](../port/test/fixtures/java/Sample.java) with most of the language            | Same output, compiled plainly, with debug information and for Java 8                                                            |
| Gson 2.11 and Commons Lang 3.17, 4,930 methods                                                | All methods rebuilt. The compiler accepts 301 of the 309 files as they are; the rest need a generic type by hand                |
| OkHttp 4.12 and Guava 33.3, 14,619 methods                                                    | 9 methods not rebuilt. Read only                                                                                                |
| Two Android apps (Appium's settings app and test server) with their libraries, 84,952 methods | 54 methods not rebuilt. Read only                                                                                               |

The test program goes through the round trip in the test suite, on every machine that has a JDK. The reader was also
given tens of thousands of files with random damage: each one gave an answer or a clear error.

## Limits

- Names that R8 or ProGuard removed are gone. `notes` says so when an app was obfuscated; start from texts with `uses`.
- Names of local variables are often not in the file. They are made up from the type and use (`str`, `i`, `throwable`).
- Generic types of local variables are not in the file either, so some rebuilt files need a cast or a type argument
  before they compile.
- A try-with-resources comes back as the `try`, `catch` and `close()` calls that the compiler wrote for it, and a
  `finally` with several ways out as copies of its code. Both run the same.
- Comments and formatting are gone; that is how compilers work.
- Packed or encrypted code is reported, not opened.
- Methods from compilers before Java 6 that use `jsr` are not rebuilt.

For devices, signing, resources in depth and debugging, use the [Android guide](guides/android/android-analysis.md) with
JADX, Apktool or adb.

Only decompile software you own or are allowed to analyse. See [RESPONSIBLE-USE.md](../RESPONSIBLE-USE.md).
