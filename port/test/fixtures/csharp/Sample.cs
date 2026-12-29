using System;
using System.Collections;
using System.Collections.Generic;
using System.Linq;
using System.Text;
using System.Threading.Tasks;

namespace Lab
{
    [Flags] public enum Layer : byte { None = 0, Ground = 1, Water = 2, Air = 4 }
    public enum State { Idle, Walk = 5, Run, Dead = -1 }
    public delegate int Combine(int a, int b);
    public interface IShape { double Area(); string Name { get; } }

    [Serializable]
    public struct Vec : IEquatable<Vec>
    {
        public float x, y;
        public static readonly Vec Zero = new Vec(0f, 0f);
        public Vec(float x, float y) { this.x = x; this.y = y; }
        public float Length => (float)Math.Sqrt(x * x + y * y);
        public static Vec operator +(Vec a, Vec b) => new Vec(a.x + b.x, a.y + b.y);
        public static Vec operator *(Vec a, float k) => new Vec(a.x * k, a.y * k);
        public static bool operator ==(Vec a, Vec b) => a.Equals(b);
        public static bool operator !=(Vec a, Vec b) => !(a == b);
        public static implicit operator bool(Vec v) => v.x != 0f || v.y != 0f;
        public bool Equals(Vec o) => x == o.x && y == o.y;
        public override bool Equals(object obj) => obj is Vec v && Equals(v);
        public override int GetHashCode() { unchecked { return (x.GetHashCode() * 397) ^ y.GetHashCode(); } }
        public override string ToString() => "(" + x + ", " + y + ")";
        public void Scale(float k) { x *= k; y *= k; }
        public float this[int i] { get { return i == 0 ? x : y; } set { if (i == 0) x = value; else y = value; } }
    }

    public abstract class Shape : IShape
    {
        protected int id;
        private static int next = 100;
        public string Label = "shape";
        public float speed = 5.5f;
        public Vec pos = new Vec(1f, 2f);
        public List<int> hits = new List<int> { 1, 2, 3 };
        protected Shape() { id = next++; }
        public abstract double Area();
        public virtual string Name => "Shape#" + id;
        public event Action<int> Hit;
        public void RaiseHit(int n) { Hit?.Invoke(n); }
        ~Shape() { next--; }
    }
    public sealed class Circle : Shape
    {
        public double R { get; private set; }
        public Circle(double r) : base() { R = r; }
        public override double Area() => Math.PI * R * R;
        public override string Name { get { return "Circle:" + base.Name; } }
    }
    public class Box<T> : Shape where T : IComparable<T>
    {
        public T W, H; readonly Dictionary<string, T> map = new Dictionary<string, T>();
        public Box(T w, T h) { W = w; H = h; map["w"] = w; map["h"] = h; }
        public override double Area() => Convert.ToDouble(W) * Convert.ToDouble(H);
        public T Max() { return W.CompareTo(H) >= 0 ? W : H; }
        public T Get(string k, T d = default(T)) { T v; if (map.TryGetValue(k, out v)) return v; return d; }
        public IEnumerable<KeyValuePair<string, T>> All() { foreach (var kv in map) yield return kv; }
    }

    public class Player
    {
        public int health = 100; public State state; int combo; float timer = 0.25f; string tag = "p\"1\"\n";
        public Layer mask = Layer.Ground | Layer.Air;
        static readonly int[] Table = { 3, 1, 4, 1, 5, 9, 2, 6 };
        static readonly string[] Names = { "ann", "bob", null, "cy" };
        public StringBuilder log = new StringBuilder();

        public int Damage(int amount, bool crit)
        {
            if (state == State.Dead) return 0;
            int d = crit ? amount * 2 : amount;
            if (health > 0 && d > 0 || combo > 3) { health -= d; combo++; }
            else if (d < 0) { health = Math.Min(100, health - d); }
            else { combo = 0; }
            if (health <= 0) { health = 0; state = State.Dead; log.Append("dead;"); }
            return d;
        }
        public string Describe(int n)
        {
            switch (n) { case 0: return "zero"; case 1: case 2: return "few"; case 10: { string s = "ten"; return s + "!"; } default: if (n < 0) goto case 0; break; }
            string r = "";
            switch (state) { case State.Idle: r = "idle"; break; case State.Walk: r = "walk"; break; case State.Run: r += "run"; goto case State.Walk; case State.Dead: r = "dead"; break; }
            return r + n;
        }
        public int Kind(string s)
        {
            switch (s) { case "a": return 1; case "b": return 2; case "gamma": return 3; case "delta": return 4; case "eps": return 5; case "zeta": return 6; case "eta": return 7; case "theta": return 8; default: return -1; }
        }
        public int KindSmall(string s) { int r; switch (s) { case "x": r = 1; break; case "y": r = 2; break; case "z": r = 3; break; default: r = 9; break; } return r * 2; }
        public int Loops(int n)
        {
            int sum = 0;
            for (int i = 0; i < n; i++) { if (i % 3 == 0) continue; if (i > 50) break; for (int j = i; j > 0; j -= 2) { sum += j; if (sum > 5000) return sum; } }
            int k = n; while (k > 0) { k /= 2; sum++; }
            do { sum--; k++; } while (k < 5);
            foreach (int t in Table) sum += t;
            foreach (var s in Names) { if (s == null) continue; sum += s.Length; }
            while (true) { sum++; if (sum % 7 == 0) break; if (sum < 0) return -1; }
            return sum;
        }
        public string Nested(int[,] g)
        {
            var sb = new StringBuilder();
            for (int y = 0; y < g.GetLength(0); y++) { for (int x = 0; x < g.GetLength(1); x++) { if (g[y, x] == 9) goto done; g[y, x]++; sb.Append(g[y, x]).Append(','); } sb.Append('|'); }
            done: sb.Append("end"); return sb.ToString();
        }
        public IEnumerator Fire(int shots, float delay)
        {
            for (int i = 0; i < shots; i++) { log.Append("shot" + i + ";"); if (health <= 0) yield break; yield return delay * i; }
            yield return null; timer += 1f;
            while (timer > 0f) { timer -= 0.5f; yield return timer; }
            log.Append("done;");
        }
        public IEnumerable<int> Walk(List<int> xs) { try { foreach (int x in xs) { if (x == 3) continue; yield return x * 2; } } finally { log.Append("fin;"); } }
        public int Lambdas(int seed)
        {
            int captured = seed; Func<int, int> add = v => v + captured; captured += 10;
            Action bump = () => { captured++; log.Append("bump;"); }; bump(); bump();
            Combine c = (a, b) => a * b; var q = Table.Where(t => t > 2).Select(t => add(t)).OrderBy(t => -t).ToList();
            q.ForEach(t => log.Append(t).Append(' ')); Predicate<int> p = IsOdd; int local = Square(4) + Square(captured);
            int Square(int z) { return z * z + seed; }
            return q.Sum() + c(3, 4) + (p(3) ? 1 : 0) + local;
        }
        static bool IsOdd(int v) => (v & 1) == 1;
        public async Task<int> LoadAsync(int n)
        {
            int total = 0;
            for (int i = 0; i < n; i++) { await Task.Delay(1); total += await Step(i); if (total > 1000) return -1; }
            try { await Fail(n); } catch (InvalidOperationException ex) when (ex.Message.Length > 2) { log.Append(ex.Message); } finally { total++; }
            return total;
        }
        static async Task<int> Step(int i) { await Task.Yield(); return i * i; }
        static async Task Fail(int n) { await Task.Yield(); if (n > 2) throw new InvalidOperationException("fail" + n); }
        public int Try(string s)
        {
            int r = 0;
            try { r = int.Parse(s); if (r == 7) return 70; r = 10 / r; }
            catch (FormatException) { r = -1; }
            catch (DivideByZeroException e) { r = -2; log.Append(e.GetType().Name); }
            finally { log.Append("f"); }
            using (var sw = new System.IO.StringWriter()) { sw.Write(r); log.Append(sw.ToString()); }
            lock (log) { log.Append('L'); }
            return r;
        }
        public long Math2(int a, uint b, long c, byte d, char e, short f)
        {
            long r = a + (long)b; r ^= c << 3; r += (byte)(d + 200); r += e - 'a'; r -= f >> 1; r += (int)(b >> 4); r += a >> 2; r += (uint)a % 7; r = r * 31 + (a & 0xff); d++; d += 5; r += d; e++; r += e; f = (short)(f * 3); r += f;
            r += (long)((double)a / 3.0) + (int)(1.5f * a); r += a > 0 ? 1 : -1; r |= 1L << (a & 7); ulong u = (ulong)r; u >>= 3; u /= 3; r += (long)(u % 1000); return ~r + (-a);
        }
        public string Floats(float a, double b) { bool lt = !(a < b); bool ge = a >= 1f; return lt + "" + ge + (float.IsNaN(a) ? "nan" : a.ToString("R")) + (b * 0.1) + (1f / 3f) + 1e10f + 123456789.125 + float.MaxValue + (a != a); }
        public string Nulls(string s, int? n, Player o) { string t = s ?? "none"; int l = s?.Length ?? -1; int m = n ?? 5; string z = o?.tag; o?.log.Append("x"); return t + l + m + z + (n.HasValue ? n.Value + 1 : 0) + (o != null && o.health > 5); }
        public string Flags(Layer l) { if ((l & Layer.Water) != 0) return "w"; if ((l & Layer.Ground) == Layer.Ground) l |= Layer.Water; l &= ~Layer.Ground; return l.ToString() + (int)l + (mask == (Layer.Ground | Layer.Air)); }
        public object Objs(object o) { if (o is string s) return s.ToUpper(); if (o is int i && i > 3) return i + 1; var a = o as int[]; if (a != null) { a[0] += 5; a[a.Length - 1]--; return a.Length; } return o is IShape sh ? sh.Name : null; }
        public string Interp(int a, double b, string c) { return $"a={a} b={b:F2} [{c,5}] {a + 1}"; }
        public int Post(int[] a) { int i = 0; int s = a[i++]; s += a[i++] * 2; a[i] = i++; s += i; int j = i--; health++; combo = health--; return s * j + combo; }
        public (int lo, int hi) MinMax(IEnumerable<int> xs) { int lo = int.MaxValue, hi = int.MinValue; foreach (var x in xs) { if (x < lo) lo = x; if (x > hi) hi = x; } return (lo, hi); }
        public static T Pick<T>(IList<T> xs, Func<T, bool> f) where T : class { for (int i = xs.Count - 1; i >= 0; i--) if (f(xs[i])) return xs[i]; return null; }
        public void RefOut(ref int a, out string b, in Vec c, params int[] rest) { a += rest.Length; b = c.ToString() + rest.Sum(); }
        public class Inner { public int v = 7; public class Deep { public Inner up = new Inner(); public int Get() => up.v; } }
    }

    public static class Ext { public static int Twice(this int v) => v * 2; public static string Join<T>(this IEnumerable<T> xs, string sep) => string.Join(sep, xs); }

    public static class Program
    {
        public static void Main()
        {
            var o = new StringBuilder(); Action<object> P = x => o.Append(x ?? "null").Append('\n');
            var p = new Player(); P(p.Damage(10, true)); P(p.health); P(p.Damage(-5, false)); P(p.Damage(0, false)); P(p.health); P(p.Describe(0) + p.Describe(2) + p.Describe(10) + p.Describe(-4) + p.Describe(44));
            p.state = State.Run; P(p.Describe(5)); p.state = State.Idle;
            foreach (var s in new[] { "a", "b", "gamma", "delta", "eps", "zeta", "eta", "theta", "nope", "x", "y", "z" }) P(p.Kind(s) + "/" + p.KindSmall(s));
            for (int n = 0; n < 80; n += 7) P(p.Loops(n));
            P(p.Nested(new int[,] { { 1, 2 }, { 3, 9 }, { 5, 6 } }));
            var e = p.Fire(3, 0.5f); while (e.MoveNext()) P(e.Current); P(p.log); p.log.Clear();
            P(p.Walk(new List<int> { 1, 2, 3, 4 }).Join(",")); foreach (var w in p.Walk(new List<int> { 5, 6 })) { P(w); break; } P(p.log); p.log.Clear();
            P(p.Lambdas(5)); P(p.log); p.log.Clear(); P(p.LoadAsync(2).Result); P(p.LoadAsync(5).Result); P(p.LoadAsync(50).Result); P(p.log); p.log.Clear();
            foreach (var s in new[] { "7", "5", "0", "q" }) P(p.Try(s)); P(p.log);
            P(p.Math2(100, 4000000000, 77, 100, 'q', -300)); P(p.Math2(-12345, 17, -9, 255, 'z', 32000)); P(p.Math2(0, 0, 0, 0, 'a', 0));
            P(p.Floats(0.5f, 2)); P(p.Floats(float.NaN, 1)); P(p.Floats(3.25f, 3.25));
            P(p.Nulls(null, null, null)); P(p.Nulls("abc", 4, p)); P(p.Flags(Layer.Ground)); P(p.Flags(Layer.Water)); P(p.Flags(Layer.Ground | Layer.Air));
            P(p.Objs("hey")); P(p.Objs(9)); P(p.Objs(2)); var arr = new[] { 1, 2, 3 }; P(p.Objs(arr)); P(arr.Join(";")); P(p.Objs(new Circle(2)) != null);
            P(p.Interp(3, 2.345, "hi")); P(p.Post(new[] { 5, 6, 7, 8 })); P(p.MinMax(new[] { 4, 2, 9 })); P(Player.Pick(new List<string> { "aa", "b", "cc" }, s => s.Length == 2));
            int q = 5; string outS; p.RefOut(ref q, out outS, new Vec(1, 2), 1, 2, 3); P(q + outS); P(new Player.Inner.Deep().Get()); P(4.Twice());
            var b = new Box<int>(3, 4); int hits = 0; b.Hit += h => hits += h; b.RaiseHit(3); b.RaiseHit(4); P(hits); P(b.Area() + b.Max() + b.Get("w") + b.Get("zz", 42)); P(b.All().Select(kv => kv.Key + kv.Value).Join("+"));
            var v = new Vec(3, 4) + new Vec(1, 1) * 2f; v[0] += 1; v.Scale(2f); P(v); P(v.Length); P(v == Vec.Zero); P(v ? "yes" : "no"); P(v.Equals((object)v)); P(b.speed + b.Label + b.pos + b.hits.Count);
            Console.Write(o.ToString());
        }
    }
}
