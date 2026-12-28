# Read-only: the default playback device and the state of the one matching -Name (partial, any case).
# Prints one JSON line:
#   {default: "<name>", match: {name, state, isDefault} | null, bluetooth: {name, connected} | null}
# state is active | disabled | not present | unplugged (a paired Bluetooth speaker that is off or out of
# range shows "not present"). bluetooth.connected comes from the Bluetooth device's own "connected" property
# (DEVPKEY {83DA6326-97A6-4088-9453-A1923F573B29} 15), read through SetupAPI: Get-PnpDeviceProperty gives the
# same value but takes about a second per device. Changes nothing. No admin needed.
# Usage: powershell -NoProfile -File audio-status.ps1 -Name 'SPEAKER'
param([string]$Name = '')
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
Add-Type -TypeDefinition @"
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDevice { int Activate(ref Guid iid, int ctx, IntPtr p, [MarshalAs(UnmanagedType.IUnknown)] out object o);
  int OpenPropertyStore(int access, out IPropertyStore store); int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id); int GetState(out int s); }
[Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceCollection { int GetCount(out int n); int Item(int i, out IMMDevice d); }
[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceEnumerator { int EnumAudioEndpoints(int flow, int mask, out IMMDeviceCollection c); int GetDefaultAudioEndpoint(int flow, int role, out IMMDevice d); }
[Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IPropertyStore { int GetCount(out int c); int GetAt(int i, out PKEY k); int GetValue(ref PKEY k, out PROPVARIANT v); }
[StructLayout(LayoutKind.Sequential)] struct PKEY { public Guid fmtid; public int pid; }
[StructLayout(LayoutKind.Explicit, Size=24)] struct PROPVARIANT { [FieldOffset(0)] public short vt; [FieldOffset(8)] public IntPtr p; }
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumerator {}
[StructLayout(LayoutKind.Sequential)] struct SP_DEVINFO_DATA { public int cbSize; public Guid g; public int inst; public IntPtr r; }
[StructLayout(LayoutKind.Sequential)] struct DEVPROPKEY { public Guid fmtid; public int pid; }
public class Endpoint { public string Name, Iface, Enumerator; public int State; public bool IsDefault; }
public class BtDevice { public string Name, Id; public int Connected; }   // Connected: 1 yes, 0 no, -1 unknown
public static class AudioStatus {
  static readonly Guid DEV = new Guid("a45c254e-df1c-4efd-8020-67d146a850e0");    // PKEY_Device_*: 14 friendly name, 24 enumerator
  static readonly Guid IFACE = new Guid("026e516e-b814-414b-83cd-856d6fef4822");  // PKEY_DeviceInterface_FriendlyName (2)
  static string Prop(IPropertyStore ps, Guid g, int pid) {
    var k = new PKEY { fmtid = g, pid = pid }; PROPVARIANT v;
    return ps.GetValue(ref k, out v) == 0 && v.vt == 31 ? Marshal.PtrToStringUni(v.p) : null; }   // VT_LPWSTR
  public static string Default;
  public static List<Endpoint> Endpoints() {
    var list = new List<Endpoint>();
    var en = (IMMDeviceEnumerator)new MMDeviceEnumerator();
    IMMDevice def; string defId = null;
    if (en.GetDefaultAudioEndpoint(0, 0, out def) == 0 && def != null) {           // render, console role
      def.GetId(out defId); IPropertyStore dps; def.OpenPropertyStore(0, out dps); Default = Prop(dps, DEV, 14); }
    IMMDeviceCollection col; en.EnumAudioEndpoints(0, 0xF, out col);                // render, every state
    int n; col.GetCount(out n);
    for (int i = 0; i < n; i++) {
      IMMDevice d; col.Item(i, out d); IPropertyStore ps; d.OpenPropertyStore(0, out ps); string id; d.GetId(out id); int st; d.GetState(out st);
      list.Add(new Endpoint { Name = Prop(ps, DEV, 14), Iface = Prop(ps, IFACE, 2), Enumerator = Prop(ps, DEV, 24), State = st, IsDefault = id == defId }); }
    return list; }

  [DllImport("setupapi.dll", SetLastError=true)] static extern IntPtr SetupDiGetClassDevs(ref Guid g, IntPtr e, IntPtr h, int f);
  [DllImport("setupapi.dll", SetLastError=true)] static extern bool SetupDiEnumDeviceInfo(IntPtr s, int i, ref SP_DEVINFO_DATA d);
  [DllImport("setupapi.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool SetupDiGetDeviceRegistryProperty(IntPtr s, ref SP_DEVINFO_DATA d, int p, out int t, byte[] b, int size, out int req);
  [DllImport("setupapi.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool SetupDiGetDeviceInstanceId(IntPtr s, ref SP_DEVINFO_DATA d, StringBuilder id, int size, out int req);
  [DllImport("setupapi.dll", SetLastError=true)] static extern bool SetupDiGetDevicePropertyW(IntPtr s, ref SP_DEVINFO_DATA d, ref DEVPROPKEY k, out int type, byte[] b, int size, out int req, int flags);
  [DllImport("setupapi.dll")] static extern bool SetupDiDestroyDeviceInfoList(IntPtr s);
  static string RegString(IntPtr set, ref SP_DEVINFO_DATA info, int prop) {
    byte[] b = new byte[1024]; int t, n;
    return SetupDiGetDeviceRegistryProperty(set, ref info, prop, out t, b, b.Length, out n) && n > 2 ? Encoding.Unicode.GetString(b, 0, n - 2) : null; }
  // paired Bluetooth devices (present or not) whose name contains match; only the device nodes, not their service nodes
  public static List<BtDevice> Bluetooth(string match) {
    var list = new List<BtDevice>();
    Guid cls = new Guid("e0cbf06c-cd8b-4647-bb8a-263b43f0f974");                       // GUID_DEVCLASS_BLUETOOTH
    var key = new DEVPROPKEY { fmtid = new Guid("83DA6326-97A6-4088-9453-A1923F573B29"), pid = 15 };
    IntPtr set = SetupDiGetClassDevs(ref cls, IntPtr.Zero, IntPtr.Zero, 0);           // 0: not only present ones
    if (set == new IntPtr(-1)) return list;
    for (int i = 0; ; i++) {
      var info = new SP_DEVINFO_DATA(); info.cbSize = Marshal.SizeOf(info);
      if (!SetupDiEnumDeviceInfo(set, i, ref info)) break;
      var sb = new StringBuilder(512); int req;
      string id = SetupDiGetDeviceInstanceId(set, ref info, sb, sb.Capacity, out req) ? sb.ToString() : "";
      if (!id.StartsWith(@"BTHENUM\DEV_", StringComparison.OrdinalIgnoreCase) && !id.StartsWith(@"BTHLE\DEV_", StringComparison.OrdinalIgnoreCase)) continue;
      string name = RegString(set, ref info, 0xC) ?? RegString(set, ref info, 0x0);  // FRIENDLYNAME, else DEVICEDESC
      if (name == null || name.IndexOf(match, StringComparison.OrdinalIgnoreCase) < 0) continue;
      byte[] v = new byte[4]; int type, n;
      int c = SetupDiGetDevicePropertyW(set, ref info, ref key, out type, v, v.Length, out n, 0) && type == 0x11 ? (v[0] != 0 ? 1 : 0) : -1;  // DEVPROP_TYPE_BOOLEAN
      list.Add(new BtDevice { Name = name, Id = id, Connected = c }); }
    SetupDiDestroyDeviceInfoList(set);
    return list; }

  // the best endpoint for a partial name: the default one, then a connected one, then not a hands-free (call) one
  public static Endpoint Best(List<Endpoint> eps, string match) {
    Endpoint best = null; int top = -1;
    foreach (var e in eps) {
      if (e.Name == null || e.Name.IndexOf(match, StringComparison.OrdinalIgnoreCase) < 0) continue;
      int s = (e.IsDefault ? 4 : 0) + (e.State == 1 ? 2 : 0) + (e.Enumerator != "BTHHFENUM" ? 1 : 0);
      if (s > top) { best = e; top = s; } }
    return best; }
  // the Bluetooth device behind that endpoint (same name), else a connected one, else the first
  public static BtDevice BestBt(List<BtDevice> bts, Endpoint ep) {
    BtDevice best = null; int top = -1;
    foreach (var b in bts) {
      int s = (ep != null && string.Equals(b.Name, ep.Iface, StringComparison.OrdinalIgnoreCase) ? 2 : 0) + (b.Connected == 1 ? 1 : 0);
      if (s > top) { best = b; top = s; } }
    return best; }
}
"@
$states = @{1 = 'active'; 2 = 'disabled'; 4 = 'not present'; 8 = 'unplugged'}
try {
  $eps = [AudioStatus]::Endpoints()
  $match = $null; $bt = $null
  if ($Name) {
    $match = [AudioStatus]::Best($eps, $Name)
    $bt = [AudioStatus]::BestBt([AudioStatus]::Bluetooth($Name), $match)
  }
  $out = [ordered]@{
    default = [AudioStatus]::Default
    match = if ($match) { [ordered]@{name = $match.Name; state = $states[$match.State]; isDefault = $match.IsDefault} } else { $null }
    bluetooth = if ($bt) { [ordered]@{name = $bt.Name; connected = if ($bt.Connected -lt 0) { $null } else { $bt.Connected -eq 1 }} } else { $null }
  }
} catch {
  $out = [ordered]@{default = $null; match = $null; bluetooth = $null; error = $_.Exception.Message}
}
$out | ConvertTo-Json -Compress -Depth 4
