// Read-only live Wants & Fears memory reader for The Sims 2 Legacy Collection (Sims2EP9.exe).
// Uses PROCESS_VM_READ | PROCESS_QUERY_INFORMATION only — never writes to or injects into the game.
// Locates the cTSWantSimulator singleton via its 3 ASLR-independent vtable RVAs (0x00F79D98, 0x00F79E9C, 0x00F79EB0)
// and walks its internal std::map trees:
//   +0x30: std::map<uint16 neighborId, std::vector<cTSWant*>> active wants
//   +0x38: std::map<uint16 neighborId, std::vector<cTSWant*>> active fears
//   +0x40: std::map<uint16 neighborId, cTSWant*>              lifetime want
// Usage: read_wants.exe <nid1,nid2,...>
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
    struct MBI {
        public IntPtr BaseAddress, AllocationBase;
        public uint AllocationProtect;
        public IntPtr RegionSize;
        public uint State, Protect, Type;
    }

    [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint a, bool inh, int pid);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll")] static extern IntPtr VirtualQueryEx(IntPtr h, IntPtr addr, out MBI mbi, uint len);
    [DllImport("kernel32.dll")] static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, int size, out IntPtr read);
    [DllImport("psapi.dll", SetLastError = true)] static extern bool EnumProcessModulesEx(IntPtr h, [Out] IntPtr[] mods, uint cb, out uint needed, uint flags);
    [DllImport("psapi.dll", CharSet = CharSet.Unicode)] static extern uint GetModuleBaseName(IntPtr h, IntPtr mod, StringBuilder sb, uint n);

    static bool ReadBytes(IntPtr h, uint addr, byte[] buf) {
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
