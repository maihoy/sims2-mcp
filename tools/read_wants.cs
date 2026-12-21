// Read-only live memory reader for The Sims 2 Legacy Collection (Sims2EP9.exe).
// Uses PROCESS_VM_READ | PROCESS_QUERY_INFORMATION only — never writes to or injects into the game.
//   read_wants.exe <nid1,nid2,...>          Wants & Fears:
// Locates the cTSWantSimulator singleton via its 3 ASLR-independent vtable RVAs (0x00F79D98, 0x00F79E9C, 0x00F79EB0)
// and walks its internal std::map trees:
//   +0x30: std::map<uint16 neighborId, std::vector<cTSWant*>> active wants
//   +0x38: std::map<uint16 neighborId, std::vector<cTSWant*>> active fears
//   +0x40: std::map<uint16 neighborId, cTSWant*>              lifetime want
//   read_wants.exe --memories <nid1,nid2,...>   Memories: see ReadMemories below.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public static class ReadWants {
    const uint PROCESS_VM_READ = 0x0010;
    const uint PROCESS_QUERY_INFORMATION = 0x0400;
    const uint MEM_COMMIT = 0x1000;
    const uint PAGE_READWRITE = 0x04;
    const uint PAGE_EXECUTE_READWRITE = 0x40;
    const uint LIST_MODULES_ALL = 0x03;

    // Sims2EP9.exe (Legacy Collection 1.18.0.189) cTSWantSimulator vtable RVAs in .rdata
    const long RVA_SIM_VT1 = 0x00F79D98L;
    const long RVA_SIM_VT2 = 0x00F79E9CL;
    const long RVA_SIM_VT3 = 0x00F79EB0L;

    [StructLayout(LayoutKind.Sequential)]
    internal struct MBI {
        public IntPtr BaseAddress, AllocationBase;
        public uint AllocationProtect;
        public IntPtr RegionSize;
        public uint State, Protect, Type;
    }

    [DllImport("kernel32.dll")] internal static extern IntPtr OpenProcess(uint a, bool inh, int pid);
    [DllImport("kernel32.dll")] internal static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll")] internal static extern IntPtr VirtualQueryEx(IntPtr h, IntPtr addr, out MBI mbi, uint len);
    [DllImport("kernel32.dll")] internal static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, int size, out IntPtr read);
    [DllImport("psapi.dll", SetLastError = true)] static extern bool EnumProcessModulesEx(IntPtr h, [Out] IntPtr[] mods, uint cb, out uint needed, uint flags);
    [DllImport("psapi.dll", CharSet = CharSet.Unicode)] static extern uint GetModuleBaseName(IntPtr h, IntPtr mod, StringBuilder sb, uint n);

    internal static bool ReadBytes(IntPtr h, uint addr, byte[] buf) {
        if (addr < 0x10000) return false;
        IntPtr rd;
        return ReadProcessMemory(h, (IntPtr)addr, buf, buf.Length, out rd) && (int)rd == buf.Length;
    }

    static uint R32(IntPtr h, uint addr) {
        byte[] b = new byte[4];
        return ReadBytes(h, addr, b) ? BitConverter.ToUInt32(b, 0) : 0;
    }

    static long GetExeBase(IntPtr h) {
        IntPtr[] mods = new IntPtr[256];
        uint needed;
        if (!EnumProcessModulesEx(h, mods, (uint)(mods.Length * IntPtr.Size), out needed, LIST_MODULES_ALL))
            return 0;
        int cnt = Math.Min(mods.Length, (int)(needed / (uint)IntPtr.Size));
        var sb = new StringBuilder(260);
        for (int i = 0; i < cnt; i++) {
            sb.Clear();
            GetModuleBaseName(h, mods[i], sb, (uint)sb.Capacity);
            if (sb.ToString().Equals("Sims2EP9.exe", StringComparison.OrdinalIgnoreCase))
                return mods[i].ToInt64();
        }
        return 0;
    }

    static uint FindWantSimulator(IntPtr h, long exeBase) {
        uint vt1 = (uint)(exeBase + RVA_SIM_VT1);
        uint vt2 = (uint)(exeBase + RVA_SIM_VT2);
        uint vt3 = (uint)(exeBase + RVA_SIM_VT3);

        long addr = 0x10000;
        uint mbiSize = (uint)Marshal.SizeOf(typeof(MBI));
        while (addr < 0xFFFFFFFFL) {
            MBI mbi;
            if (VirtualQueryEx(h, (IntPtr)addr, out mbi, mbiSize) == IntPtr.Zero) break;
            long rSize = (long)mbi.RegionSize;
            long rBase = (long)mbi.BaseAddress;
            if (mbi.State == MEM_COMMIT && (mbi.Protect == PAGE_READWRITE || mbi.Protect == PAGE_EXECUTE_READWRITE) && rSize > 0 && rSize <= 64 * 1024 * 1024) {
                byte[] buf = new byte[rSize];
                IntPtr rd;
                if (ReadProcessMemory(h, mbi.BaseAddress, buf, (int)rSize, out rd) && (int)rd >= 0x48) {
                    int n = (int)rd - 0x48;
                    for (int i = 0; i <= n; i += 4) {
                        if (BitConverter.ToUInt32(buf, i) == vt1 &&
                            BitConverter.ToUInt32(buf, i + 4) == vt2 &&
                            BitConverter.ToUInt32(buf, i + 8) == vt3) {
                            return (uint)(rBase + i);
                        }
                    }
                }
            }
            addr = rBase + Math.Max(rSize, 4096);
        }
        return 0;
    }

    // Binary search in MSVC std::map<uint16, T> (node layout: +0 L, +4 P, +8 R, +12 flags(isnil at +13), +16 uint16 key, +20 value)
    static uint MapFindNode(IntPtr h, uint headPtr, ushort targetKey) {
        if (headPtr < 0x10000) return 0;
        uint cur = R32(h, headPtr + 4); // head->parent == root
        byte[] node = new byte[20];
        for (int steps = 0; steps < 64 && cur >= 0x10000 && cur != headPtr; steps++) {
            if (!ReadBytes(h, cur, node)) return 0;
            if (node[13] != 0) return 0; // isnil
            ushort k = BitConverter.ToUInt16(node, 16);
            if (k == targetKey) return cur;
            cur = targetKey < k ? BitConverter.ToUInt32(node, 0) : BitConverter.ToUInt32(node, 8);
        }
        return 0;
    }

    static bool AppendWantJson(IntPtr h, StringBuilder sb, ref bool first, ushort nid, string kind, uint wantPtr) {
        byte[] w = new byte[60];
        if (!ReadBytes(h, wantPtr, w)) return false;
        uint refc = BitConverter.ToUInt32(w, 8);
        uint guid = BitConverter.ToUInt32(w, 16);
        if (guid == 0) return false;
        uint otype = BitConverter.ToUInt32(w, 20);
        uint oval = BitConverter.ToUInt32(w, 24);
        ushort prop = BitConverter.ToUInt16(w, 28);
        int score = BitConverter.ToInt32(w, 44);
        int infl = BitConverter.ToInt32(w, 48);
        byte flags = w[56];

        if (!first) sb.Append(',');
        first = false;
        sb.Append("{\"sim\":").Append(nid)
          .Append(",\"kind\":\"").Append(kind).Append("\"")
          .Append(",\"refc\":").Append(refc)
          .Append(",\"guid\":").Append(guid)
          .Append(",\"otype\":").Append(otype)
          .Append(",\"oval\":").Append(oval)
          .Append(",\"prop\":").Append(prop)
          .Append(",\"score\":").Append(score)
          .Append(",\"infl\":").Append(infl)
          .Append(",\"flags\":").Append(flags)
          .Append(",\"isLtw\":").Append(kind == "ltw" ? "true" : "false")
          .Append('}');
        return true;
    }

    static void ReadVectorAtNode(IntPtr h, StringBuilder sb, ref bool first, ushort nid, string kind, uint nodePtr) {
        if (nodePtr == 0) return;
        byte[] vec = new byte[12];
        if (!ReadBytes(h, nodePtr + 20, vec)) return;
        uint begin = BitConverter.ToUInt32(vec, 0);
        uint end = BitConverter.ToUInt32(vec, 4);
        if (begin < 0x10000 || end <= begin || end - begin > 64) return;
        int count = (int)((end - begin) / 4);
        byte[] ptrs = new byte[count * 4];
        if (!ReadBytes(h, begin, ptrs)) return;
        for (int i = 0; i < count; i++) {
            uint wp = BitConverter.ToUInt32(ptrs, i * 4);
            if (wp >= 0x10000) AppendWantJson(h, sb, ref first, nid, kind, wp);
        }
    }

    public static int Main(string[] args) {
        var procs = Process.GetProcessesByName("Sims2EP9");
        if (procs.Length == 0) {
            Console.WriteLine("{\"ok\":false,\"error\":\"Sims2EP9.exe is not running\"}");
            return 1;
        }
        if (args.Length > 0 && args[0] == "--memories") {
            var wanted = new List<uint>();
            if (args.Length > 1) foreach (var tok in args[1].Split(',')) { uint v; if (uint.TryParse(tok.Trim(), out v) && v > 0 && v <= 0xFFFF) wanted.Add(v); }
            if (wanted.Count == 0) {
                Console.WriteLine("{\"ok\":false,\"error\":\"Provide comma-separated neighborIds\"}");
                return 1;
            }
            IntPtr hm = OpenProcess(PROCESS_VM_READ | PROCESS_QUERY_INFORMATION, false, procs[0].Id);
            if (hm == IntPtr.Zero) {
                Console.WriteLine("{\"ok\":false,\"error\":\"OpenProcess failed: " + Marshal.GetLastWin32Error() + "\"}");
                return 1;
            }
            try { return ReadMemories.Run(hm, procs[0].Id, wanted); } finally { CloseHandle(hm); }
        }
        var nids = new List<ushort>();
        if (args.Length > 0 && !string.IsNullOrWhiteSpace(args[0])) {
            foreach (var tok in args[0].Split(',')) {
                ushort v;
                if (ushort.TryParse(tok.Trim(), out v)) nids.Add(v);
            }
        }
        if (nids.Count == 0) {
            Console.WriteLine("{\"ok\":false,\"error\":\"Provide comma-separated neighborIds\"}");
            return 1;
        }

        IntPtr h = OpenProcess(PROCESS_VM_READ | PROCESS_QUERY_INFORMATION, false, procs[0].Id);
        if (h == IntPtr.Zero) {
            Console.WriteLine("{\"ok\":false,\"error\":\"OpenProcess failed: " + Marshal.GetLastWin32Error() + "\"}");
            return 1;
        }

        try {
            long exeBase = GetExeBase(h);
            if (exeBase == 0) {
                Console.WriteLine("{\"ok\":false,\"error\":\"Could not locate Sims2EP9.exe module base\"}");
                return 1;
            }
            uint simAddr = FindWantSimulator(h, exeBase);
            if (simAddr == 0) {
                Console.WriteLine("{\"ok\":false,\"error\":\"cTSWantSimulator singleton not found in memory (is a neighborhood loaded?)\"}");
                return 1;
            }

            uint headWants = R32(h, simAddr + 0x30);
            uint headFears = R32(h, simAddr + 0x38);
            uint headLtw   = R32(h, simAddr + 0x40);

            var sb = new StringBuilder(8192);
            sb.Append("{\"ok\":true,\"pid\":").Append(procs[0].Id)
              .Append(",\"exeBase\":\"0x").Append(exeBase.ToString("X8"))
              .Append("\",\"wantSim\":\"0x").Append(simAddr.ToString("X8"))
              .Append("\",\"entries\":[");
            bool first = true;

            foreach (ushort nid in nids) {
                // Lifetime Want
                uint ltwNode = MapFindNode(h, headLtw, nid);
                if (ltwNode != 0) {
                    uint ltwPtr = R32(h, ltwNode + 20);
                    if (ltwPtr >= 0x10000) AppendWantJson(h, sb, ref first, nid, "ltw", ltwPtr);
                }
                // Active Wants (exact slots)
                uint wNode = MapFindNode(h, headWants, nid);
                ReadVectorAtNode(h, sb, ref first, nid, "want", wNode);
                // Active Fears (exact slots)
                uint fNode = MapFindNode(h, headFears, nid);
                ReadVectorAtNode(h, sb, ref first, nid, "fear", fNode);
            }

            sb.Append("]}");
            Console.WriteLine(sb.ToString());
            return 0;
        } finally {
            CloseHandle(h);
        }
    }
}

// Live memories. The game keeps the description of every Sim it has loaded (on the lot or visiting), and at
// +0x228 after the Sim's neighbor id in that description lies a std::vector<Memory> { first, last, end } of
// 28-byte records
//     [u32 type GUID][u32 subject GUID][u32 flags: 4 = a bad memory][4 x i32 values]
// with no date. The subject is the Sim the memory is about (the owner when there is none); 0x6DD33865 marks an
// internal record ("has had a first kiss" and the like) that the game neither shows nor saves.
// Verified 2026-12-21: among tens of thousands of places that hold the id of a Sim on the lot, exactly one is
// followed by such a vector of memory types; a Sim who is not loaded has none. The caller knows the memory
// types and picks the list; this reader only reports every list that has the shape.
public static class ReadMemories {
    const int OFFSET = 0x228, REC = 28, MAX_RECORDS = 5000, MAX_CAPACITY = 20000;
    const uint MEM_COMMIT = 0x1000;

    static bool Heap(uint v) { return v >= 0x10000 && v < 0x7FF00000 && (v & 3) == 0; }

    static string Hex8(uint v) { return "0x" + v.ToString("X8"); }

    // The records of the vector at addr: null when it is not a list of 28-byte records (empty = true for an empty one).
    static List<uint[]> ListAt(IntPtr h, uint addr, out bool empty) {
        empty = false;
        byte[] v = new byte[12];
        if (!ReadWants.ReadBytes(h, (uint)(addr + OFFSET), v)) return null;
        uint first = BitConverter.ToUInt32(v, 0), last = BitConverter.ToUInt32(v, 4), end = BitConverter.ToUInt32(v, 8);
        if (!Heap(first) || last < first || end < last || (last - first) % REC != 0 || (last - first) / REC > MAX_RECORDS || (end - first) / REC > MAX_CAPACITY) return null;
        if (last == first) { empty = true; return null; }
        byte[] data = new byte[last - first];
        if (!ReadWants.ReadBytes(h, first, data)) return null;
        var recs = new List<uint[]>(data.Length / REC);
        for (int i = 0; i + REC <= data.Length; i += REC) {
            if (BitConverter.ToUInt32(data, i + 8) >= 0x100) return null;	// not a small flags word: not a memory record
            var r = new uint[7];
            for (int k = 0; k < 7; k++) r[k] = BitConverter.ToUInt32(data, i + 4 * k);
            recs.Add(r);
        }
        return recs;
    }

    public static int Run(IntPtr h, int pid, List<uint> nids) {
        var wanted = new HashSet<uint>(nids);
        var lists = new Dictionary<uint, List<string>>();	// neighbor id -> the lists found behind it, as JSON
        var empties = new Dictionary<uint, int>();		// neighbor id -> empty vectors seen (not proof of anything)
        long addr = 0x10000;
        uint mbiSize = (uint)Marshal.SizeOf(typeof(ReadWants.MBI));
        while (addr < 0x7FF00000L) {
            ReadWants.MBI mbi;
            if (ReadWants.VirtualQueryEx(h, (IntPtr)addr, out mbi, mbiSize) == IntPtr.Zero) break;
            long size = (long)mbi.RegionSize, baseAddr = (long)mbi.BaseAddress;
            if (mbi.State == MEM_COMMIT && size > 0 && size <= 256L * 1024 * 1024 && (mbi.Protect & 0x100) == 0 && mbi.Protect != 0x01 && mbi.Protect != 0x00) {
                var buf = new byte[size];
                IntPtr rd;
                if (ReadWants.ReadProcessMemory(h, mbi.BaseAddress, buf, (int)size, out rd) && (int)rd > 16) {
                    int n = (int)rd;
                    for (int i = 0; i + 4 <= n; i += 4) {
                        uint v = BitConverter.ToUInt32(buf, i);
                        if (!wanted.Contains(v)) continue;
                        bool empty;
                        List<uint[]> recs = ListAt(h, (uint)(baseAddr + i), out empty);
                        if (recs == null) {
                            if (empty) { int c; empties.TryGetValue(v, out c); empties[v] = c + 1; }
                            continue;
                        }
                        var one = new StringBuilder(recs.Count * 60);
                        one.Append("{\"address\":\"").Append(Hex8((uint)(baseAddr + i))).Append("\",\"records\":[");
                        for (int k = 0; k < recs.Count; k++) {
                            if (k > 0) one.Append(',');
                            one.Append('[');
                            for (int j = 0; j < 7; j++) { if (j > 0) one.Append(','); one.Append(recs[k][j]); }
                            one.Append(']');
                        }
                        one.Append("]}");
                        List<string> got;
                        if (!lists.TryGetValue(v, out got)) { got = new List<string>(); lists[v] = got; }
                        got.Add(one.ToString());
                    }
                }
            }
            addr = baseAddr + Math.Max(size, 4096);
        }
        var sb = new StringBuilder(4096);
        sb.Append("{\"ok\":true,\"pid\":").Append(pid).Append(",\"sims\":[");
        bool firstSim = true;
        foreach (uint nid in nids) {
            if (!firstSim) sb.Append(',');
            firstSim = false;
            sb.Append("{\"neighborId\":").Append(nid).Append(",\"lists\":[");
            List<string> got2;
            if (lists.TryGetValue(nid, out got2)) for (int k = 0; k < got2.Count; k++) { if (k > 0) sb.Append(','); sb.Append(got2[k]); }
            int e;
            sb.Append("],\"emptyCandidates\":").Append(empties.TryGetValue(nid, out e) ? e : 0).Append('}');
        }
        sb.Append("]}");
        Console.WriteLine(sb.ToString());
        return 0;
    }
}
