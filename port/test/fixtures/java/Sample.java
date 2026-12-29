// Compiled, decompiled, compiled again and run by java.test.mjs: both programs must print the same.
import java.io.IOException;
import java.io.StringReader;
import java.util.*;
import java.util.function.*;

public class Sample {
    enum Mood {
        CALM(1) { @Override int act(int x) { return x + level; } },
        ANGRY(3) { @Override int act(int x) { return x * level; } },
        GONE(0);
        final int level;
        Mood(int level) { this.level = level; }
        int act(int x) { return -x; }
        static Mood of(String s) { for (Mood m : values()) if (m.name().equalsIgnoreCase(s)) return m; return GONE; }
    }
    interface Shape { double area(); default String label() { return getClass().getSimpleName() + ":" + Math.round(area() * 100); } }
    static class Circle implements Shape { private final double r; Circle(double r) { this.r = r; } public double area() { return Math.PI * r * r; } }
    static final class Box<T extends Comparable<T>> implements Comparable<Box<T>> {
        private final T value; private static int made;
        Box(T value) { this.value = value; made++; }
        T get() { return value; }
        @Override public int compareTo(Box<T> o) { return value.compareTo(o.value); }
    }
    class Counter {
        private int hits; private long total = 5;
        int hit(int by) { hits += by; total *= 31; total ^= hits; seen++; return hits++; }
    }
    static class Res implements AutoCloseable {
        final String n; Res(String n) { this.n = n; LOG.append("open ").append(n).append(';'); }
        @Override public void close() { LOG.append("close ").append(n).append(';'); }
    }
    static final StringBuilder LOG = new StringBuilder();
    static final int[][] GRID = { { 1, 2, 3 }, { 4, 5 }, {} };
    static final Map<String, Integer> PRICES = new TreeMap<>();
    static { PRICES.put("apple", 3); PRICES.put("pear", 4); PRICES.put("fig", 12); }
    private int seen;
    private final Object lock = new Object();

    static String word(String s) {
        switch (s) {
            case "one": return "1";
            case "two": case "deux": return "2";
            case "Aa": return "same hash A";
            case "BB": return "same hash B";
            default: return "?" + s.length();
        }
    }
    static int number(int n) {
        int r = 0;
        switch (n) { case 1: r = 10; case 2: r += 5; break; case 7: return -1; default: r = n; }
        return r;
    }
    static int mood(Mood m) { switch (m) { case CALM: return 1; case ANGRY: return 2; default: return 3; } }
    static int loops(int n) {
        int sum = 0;
        outer:
        for (int i = 0; i < n; i++) {
            for (int j = 0; ; j++) {
                if (j > i) break;
                if ((i + j) % 7 == 6) continue outer;
                if (sum > 500) break outer;
                sum += i * j - (j & 3);
            }
            int k = i;
            while (k > 0) { k >>= 1; sum++; }
            do { sum--; k++; } while (k < 3 && sum % 2 == 0);
        }
        return sum;
    }
    static int tries(String s) {
        int r = 0;
        try { r = Integer.parseInt(s); if (r == 13) return 100; if (r < 0) throw new IllegalStateException("negative " + r); }
        catch (NumberFormatException e) { r = -2; LOG.append("bad;"); }
        catch (IllegalStateException | ArithmeticException e) { LOG.append(e.getMessage()).append(';'); r = -3; }
        finally { LOG.append("fin").append(r).append(';'); }
        return r * 2;
    }
    static String resources(boolean fail) {
        try (Res a = new Res("a"); Res b = new Res("b")) { if (fail) throw new IOException(a.n + b.n); return a.n; }
        catch (IOException e) { return "io " + e.getMessage(); }
    }
    int locked(int n) { synchronized (lock) { if (n > 3) return seen; seen += n; } return seen * 2; }
    synchronized long mixed(byte b, char c, short s, long l, float f, double d) {
        final byte seven = 7; final short two = 2; // same bytecode as += 7, without a cast that nobody sees
        long x = b + c * 2L - s; x <<= 3; x ^= l >>> 5; b += seven; c++; s *= two;
        return x + b + c + s + (long) (f / 3) + (int) d + (f < d ? 1 : 0) + (Double.isNaN(d) || d >= 2.5 ? 10 : 20);
    }
    static int sum(int... v) { int t = 0; for (int x : v) t += x; return t; }
    static <T, R> List<R> map(List<? extends T> in, Function<? super T, ? extends R> f) { List<R> out = new ArrayList<>(); for (T t : in) out.add(f.apply(t)); return out; }
    static String ternary(Integer a, int b) { return a == null ? "none" : a > b ? "more" : a == b ? "same" : "less"; }
    static boolean logic(int a, int b, boolean c) { return (a > 0 && b > 0 || c) && !(a == b && !c) ^ a > 10; }
    static Iterator<Integer> count(final int from, final int to) {
        return new Iterator<Integer>() { int at = from; public boolean hasNext() { return at < to; } public Integer next() { return at++; } };
    }

    public static void main(String[] args) throws Exception {
        Sample s = new Sample(); Counter c = s.new Counter();
        for (String w : new String[] { "one", "two", "deux", "Aa", "BB", "three" }) System.out.print(word(w) + ",");
        System.out.println();
        for (int i = 0; i < 9; i++) System.out.print(number(i) + " " + loops(i * 5) + ";");
        System.out.println();
        for (Mood m : Mood.values()) System.out.print(m + "=" + m.act(6) + "/" + mood(m) + " ");
        System.out.println(Mood.of("angry") + " " + Mood.of("x"));
        for (String t : new String[] { "13", "4", "-4", "zz" }) System.out.print(tries(t) + " ");
        System.out.println(resources(false) + " " + resources(true) + " " + LOG);
        System.out.println(s.locked(2) + " " + s.locked(9) + " " + c.hit(3) + " " + c.hit(4) + " " + c.total + " " + s.seen);
        System.out.println(s.mixed((byte) 125, 'x', (short) -9, -77L, 10.5f, 2.5) + " " + s.mixed((byte) 1, '\n', (short) 30000, Long.MIN_VALUE, Float.NaN, Double.NaN));
        System.out.println(sum() + sum(1, 2, 3) + " " + ternary(null, 1) + ternary(5, 1) + ternary(1, 1) + ternary(0, 1) + logic(1, 2, false) + logic(11, 11, false) + logic(0, 0, true));
        List<Box<String>> boxes = new ArrayList<>();
        for (String k : PRICES.keySet()) boxes.add(new Box<>(k + PRICES.get(k)));
        Collections.sort(boxes, Collections.reverseOrder());
        final int plus = args.length + 3;
        System.out.println(map(boxes, b -> b.get().toUpperCase(Locale.ROOT) + plus) + " " + map(Arrays.asList(1, 2, 3), Integer::toBinaryString) + Box.made);
        Supplier<Shape> maker = () -> new Circle(plus); BiFunction<Integer, Integer, Integer> add = Integer::sum; Runnable r = () -> { for (int i = 0; i < 2; i++) LOG.append(i); };
        r.run();
        System.out.println(maker.get().label() + " " + add.apply(4, 5) + " " + LOG.length());
        for (Iterator<Integer> it = count(2, 5); it.hasNext(); ) System.out.print(it.next() + "|");
        long big = 0; for (int[] row : GRID) for (int v : row) big = big * 1000003L + v;
        char ch = 'a'; ch += 2; int[] a = { 3, 1, 2 }; int i = 0; a[i++] += 5; a[i] <<= i++; a[2]--;
        System.out.println(big + " " + ch + (char) (ch + 1) + (ch + 1) + Arrays.toString(a) + i + "\t\"q\" \u20ac \\");
        StringReader in = new StringReader("hey"); int x; StringBuilder back = new StringBuilder(); while ((x = in.read()) != -1) back.insert(0, (char) x);
        System.out.println(back);
    }
}
