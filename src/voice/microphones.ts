import { execFile } from "node:child_process";

export interface MicrophoneInfo {
  /** Number of the device for SoX. It changes when another device is plugged in or out. */
  index: number;
  name: string;
  isDefault: boolean;
}

/**
 * The numbers come from the multimedia API, which SoX uses but cuts the names at 31 characters. The full names and
 * the default device come from Core Audio. Constant script: nothing from the user goes in it.
 */
const SCRIPT = String.raw`
[Console]::OutputEncoding=[Text.Encoding]::UTF8
Add-Type -TypeDefinition @"
using System; using System.Collections.Generic; using System.Runtime.InteropServices;
[StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] public struct Caps{public ushort m;public ushort p;public uint v;[MarshalAs(UnmanagedType.ByValTStr,SizeConst=32)]public string n;public uint f;public ushort c;public ushort r;}
[Guid("BCDE0395-E52F-467C-8E3D-C4579291692E"),ComImport] class Enumerator{}
[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] interface IEnumerator{[PreserveSig]int All(int flow,int mask,out ICollection c);[PreserveSig]int Default(int flow,int role,out IDevice d);}
[Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] interface ICollection{[PreserveSig]int Count(out uint n);[PreserveSig]int Item(uint i,out IDevice d);}
[Guid("D666063F-1587-4E43-81F1-B948E807363F"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] interface IDevice{[PreserveSig]int Activate(ref Guid g,int c,IntPtr p,out IntPtr o);[PreserveSig]int Open(int a,out IStore s);}
[StructLayout(LayoutKind.Sequential)] public struct Key{public Guid g;public int i;}
[StructLayout(LayoutKind.Sequential)] public struct Value{public ushort t;public ushort a;public ushort b;public ushort c;public IntPtr p;public IntPtr q;}
[Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] interface IStore{[PreserveSig]int Count(out int n);[PreserveSig]int At(int i,out Key k);[PreserveSig]int Get(ref Key k,out Value v);}
public static class Mics{
[DllImport("winmm.dll")] static extern uint waveInGetNumDevs();
[DllImport("winmm.dll",CharSet=CharSet.Unicode)] static extern uint waveInGetDevCapsW(IntPtr i,ref Caps c,uint s);
public static List<string> Numbered(){var l=new List<string>();for(uint i=0;i<waveInGetNumDevs();i++){var c=new Caps();waveInGetDevCapsW((IntPtr)(int)i,ref c,(uint)Marshal.SizeOf(typeof(Caps)));l.Add(c.n??"");}return l;}
static string Name(IDevice d){IStore s;if(d.Open(0,out s)!=0)return "";var k=new Key{g=new Guid("a45c254e-df1c-4efd-8020-67d146a850e0"),i=14};Value v;return s.Get(ref k,out v)==0&&v.t==31?Marshal.PtrToStringUni(v.p):"";}
public static string Default(){IDevice d;return ((IEnumerator)new Enumerator()).Default(1,0,out d)==0?Name(d):"";}
public static List<string> Full(){var l=new List<string>();ICollection c;if(((IEnumerator)new Enumerator()).All(1,1,out c)!=0)return l;uint n;c.Count(out n);for(uint i=0;i<n;i++){IDevice d;if(c.Item(i,out d)==0)l.Add(Name(d));}return l;}}
"@
ConvertTo-Json -Compress @{numbered=@([Mics]::Numbered());full=@([Mics]::Full());default=[Mics]::Default()}
`;

/** Joins what both Windows interfaces say. Exported for tests. */
export function parseMicrophones(json: string): MicrophoneInfo[] {
  let data: { numbered?: unknown; full?: unknown; default?: unknown };
  try {
    data = JSON.parse(json.replace(/^\uFEFF/, "")) as typeof data;
  } catch {
    return [];
  }
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : []);
  const free = strings(data?.full);
  const microphones = strings(data?.numbered).map((short, index) => {
    // Two devices may share the first 31 characters, so each full name is used once
    const at = free.findIndex((full) => full.startsWith(short));
    return { index, name: (short && at >= 0 ? free.splice(at, 1)[0]! : short).trim(), isDefault: false };
  });
  const main = typeof data?.default === "string" ? microphones.find((m) => m.name === (data.default as string).trim()) : undefined;
  if (main) main.isDefault = true;
  return microphones.filter((m) => m.name);
}

/** The microphones that Windows has now. Empty when it cannot be known, and EV then uses the default one. */
export function listMicrophones(): Promise<MicrophoneInfo[]> {
  if (process.platform !== "win32") return Promise.resolve([]);
  return new Promise((resolve) => {
    const args = ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(SCRIPT, "utf16le").toString("base64")];
    execFile("powershell.exe", args, { windowsHide: true, timeout: 15_000, encoding: "utf8" }, (error, stdout) => resolve(error ? [] : parseMicrophones(stdout)));
  });
}
