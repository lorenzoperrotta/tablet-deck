// Deck helper: proceso persistente que recibe comandos por stdin (uno por línea, campos
// separados por TAB) y responde una línea JSON por stdout. Maneja audio (Core Audio),
// cámara de la reunión activa (atajo de la app), teclas multimedia, bloqueo de sesión
// y "enfocar si está abierta, si no abrir" para apps y carpetas.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32;

namespace DeckHelper
{
    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    class MMDeviceEnumeratorCom { }

    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDeviceEnumerator
    {
        int EnumAudioEndpoints(int dataFlow, int stateMask, out IMMDeviceCollection devices);
        int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice endpoint);
    }

    [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDeviceCollection
    {
        int GetCount(out int count);
        int Item(int index, out IMMDevice device);
    }

    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDevice
    {
        int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
    }

    [ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioEndpointVolume
    {
        int RegisterControlChangeNotify(IntPtr notify);
        int UnregisterControlChangeNotify(IntPtr notify);
        int GetChannelCount(out uint count);
        int SetMasterVolumeLevel(float level, ref Guid ctx);
        int SetMasterVolumeLevelScalar(float level, ref Guid ctx);
        int GetMasterVolumeLevel(out float level);
        int GetMasterVolumeLevelScalar(out float level);
        int SetChannelVolumeLevel(uint ch, float level, ref Guid ctx);
        int SetChannelVolumeLevelScalar(uint ch, float level, ref Guid ctx);
        int GetChannelVolumeLevel(uint ch, out float level);
        int GetChannelVolumeLevelScalar(uint ch, out float level);
        int SetMute([MarshalAs(UnmanagedType.Bool)] bool mute, ref Guid ctx);
        int GetMute([MarshalAs(UnmanagedType.Bool)] out bool mute);
    }

    static class Program
    {
        const int eRender = 0, eCapture = 1;
        const int eConsole = 0, eCommunications = 2;
        static Guid ctx = Guid.Empty;

        // ---------- Win32 ----------
        delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
        [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
        [DllImport("user32.dll")] static extern bool LockWorkStation();
        [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder sb, int max);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder sb, int max);
        [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
        [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
        [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
        [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
        [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
        [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
        [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
        [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool attach);
        [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();

        [StructLayout(LayoutKind.Sequential)]
        struct SYSTEM_POWER_STATUS
        {
            public byte ACLineStatus, BatteryFlag, BatteryLifePercent, SystemStatusFlag;
            public int BatteryLifeTime, BatteryFullLifeTime;
        }
        [DllImport("kernel32.dll")] static extern bool GetSystemPowerStatus(out SYSTEM_POWER_STATUS s);

        // ---------- ¿sesión bloqueada? ----------
        // Con la sesión bloqueada, el escritorio de entrada es el de Winlogon y un proceso de usuario no puede abrirlo.
        [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
        [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr h);
        static bool SessionLocked()
        {
            IntPtr d = OpenInputDesktop(0, false, 0x0100);   // DESKTOP_SWITCHDESKTOP
            if (d == IntPtr.Zero) return true;
            CloseDesktop(d);
            return false;
        }

        // ---------- modo claro / oscuro de Windows ----------
        const string PERSONALIZE = @"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize";
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint msg, UIntPtr wParam, string lParam, uint flags, uint timeout, out UIntPtr result);

        static string LightTheme()
        {
            try
            {
                using (var k = Registry.CurrentUser.OpenSubKey(PERSONALIZE))
                {
                    if (k == null) return "null";
                    var v = k.GetValue("AppsUseLightTheme");
                    return v == null || Convert.ToInt32(v) != 0 ? "true" : "false";
                }
            }
            catch { return "null"; }
        }

        static void ToggleTheme()
        {
            bool light = LightTheme() == "true";
            using (var k = Registry.CurrentUser.CreateSubKey(PERSONALIZE))
            {
                k.SetValue("AppsUseLightTheme", light ? 0 : 1, RegistryValueKind.DWord);
                k.SetValue("SystemUsesLightTheme", light ? 0 : 1, RegistryValueKind.DWord);
            }
            NotifyTheme();
        }

        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string title);
        [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);

        // Avisar del cambio de modo. Primero, directo a cada barra de tareas (la del monitor principal
        // y las de los monitores extendidos, que ignoran a veces el aviso general); después, a todas
        // las ventanas. Va en segundo plano porque el aviso general tarda varios segundos.
        static void NotifyTheme()
        {
            var t = new Thread(() =>
            {
                UIntPtr r;
                foreach (var cls in new[] { "Shell_TrayWnd", "Shell_SecondaryTrayWnd" })
                {
                    IntPtr h = IntPtr.Zero;
                    while ((h = FindWindowEx(IntPtr.Zero, h, cls, null)) != IntPtr.Zero)
                    {
                        SendMessageTimeout(h, 0x001A, UIntPtr.Zero, "ImmersiveColorSet", 0x0002, 1000, out r);
                        SendMessageTimeout(h, 0x001A, UIntPtr.Zero, "WindowsThemeElement", 0x0002, 1000, out r);
                        PostMessage(h, 0x031A, IntPtr.Zero, IntPtr.Zero);   // WM_THEMECHANGED
                    }
                }
                SendMessageTimeout((IntPtr)0xffff, 0x001A, UIntPtr.Zero, "ImmersiveColorSet", 0x0002, 300, out r);
            });
            t.IsBackground = true;
            t.Start();
        }

        // ---------- brillo de la pantalla interna (WMI) ----------
        static int brightCache = -1;
        static DateTime brightAt = DateTime.MinValue;
        static int GetBright()
        {
            if ((DateTime.Now - brightAt).TotalSeconds < 5) return brightCache;
            brightAt = DateTime.Now;
            brightCache = -1;
            try
            {
                using (var s = new System.Management.ManagementObjectSearcher("root\\WMI", "SELECT CurrentBrightness FROM WmiMonitorBrightness"))
                    foreach (System.Management.ManagementObject o in s.Get()) { brightCache = Convert.ToInt32(o["CurrentBrightness"]); break; }
            }
            catch { }
            return brightCache;
        }
        static void SetBright(int v)
        {
            v = Math.Max(0, Math.Min(100, v));
            using (var mc = new System.Management.ManagementClass("root\\WMI", "WmiMonitorBrightnessMethods", null))
                foreach (System.Management.ManagementObject o in mc.GetInstances())
                    o.InvokeMethod("WmiSetBrightness", new object[] { (uint)1, (byte)v });
            brightCache = v;
            brightAt = DateTime.Now;
        }

        // {"pct":N,"charging":bool} o null si no hay batería
        static string Battery()
        {
            SYSTEM_POWER_STATUS s;
            if (!GetSystemPowerStatus(out s) || (s.BatteryFlag & 128) != 0 || s.BatteryLifePercent > 100) return "null";
            return "{\"pct\":" + s.BatteryLifePercent + ",\"charging\":" + (s.ACLineStatus == 1 ? "true" : "false") + "}";
        }

        // ---------- audio ----------
        static IAudioEndpointVolume GetVol(int flow, int role)
        {
            try
            {
                var en = (IMMDeviceEnumerator)new MMDeviceEnumeratorCom();
                IMMDevice dev;
                if (en.GetDefaultAudioEndpoint(flow, role, out dev) != 0 || dev == null) return null;
                Guid iid = typeof(IAudioEndpointVolume).GUID;
                object o;
                if (dev.Activate(ref iid, 23, IntPtr.Zero, out o) != 0) return null;
                return (IAudioEndpointVolume)o;
            }
            catch { return null; }
        }

        // Todos los micrófonos activos: las apps pueden usar uno que no es el predeterminado
        // (ej. el predeterminado es la webcam del celular y Meet usa el de la notebook).
        static List<IAudioEndpointVolume> AllMics()
        {
            var list = new List<IAudioEndpointVolume>();
            try
            {
                var en = (IMMDeviceEnumerator)new MMDeviceEnumeratorCom();
                IMMDeviceCollection col;
                if (en.EnumAudioEndpoints(eCapture, 1 /* DEVICE_STATE_ACTIVE */, out col) != 0 || col == null) return list;
                int n;
                col.GetCount(out n);
                Guid iid = typeof(IAudioEndpointVolume).GUID;
                for (int i = 0; i < n; i++)
                {
                    IMMDevice dev; object o;
                    if (col.Item(i, out dev) != 0 || dev == null) continue;
                    if (dev.Activate(ref iid, 23, IntPtr.Zero, out o) == 0 && o != null) list.Add((IAudioEndpointVolume)o);
                }
            }
            catch { }
            return list;
        }

        static void ToggleMic()
        {
            // El estado de referencia es el del micrófono predeterminado (lo que muestra el deck).
            var reference = GetVol(eCapture, eCommunications) ?? GetVol(eCapture, eConsole);
            if (reference == null) return;
            bool muted;
            reference.GetMute(out muted);
            foreach (var m in AllMics()) { try { m.SetMute(!muted, ref ctx); } catch { } }
        }

        static void StepVolume(float delta)
        {
            var spk = GetVol(eRender, eConsole);
            if (spk == null) return;
            float v;
            spk.GetMasterVolumeLevelScalar(out v);
            v = Math.Max(0f, Math.Min(1f, v + delta));
            spk.SetMasterVolumeLevelScalar(v, ref ctx);
            if (delta > 0) spk.SetMute(false, ref ctx);
        }

        static void StepVolumePct(int delta)
        {
            var spk = GetVol(eRender, eConsole);
            if (spk == null) return;
            float v;
            spk.GetMasterVolumeLevelScalar(out v);
            int cur = (int)Math.Round(v * 100);
            int next = delta > 0 ? (cur / 2 + 1) * 2 : ((cur + 1) / 2 - 1) * 2;   // al par siguiente/anterior, como Windows
            next = Math.Max(0, Math.Min(100, next));
            spk.SetMasterVolumeLevelScalar(next / 100f, ref ctx);
            if (delta > 0) spk.SetMute(false, ref ctx);   // subir saca el mute; bajar no lo toca
        }

        static void SetVolume(int pct)
        {
            var spk = GetVol(eRender, eConsole);
            if (spk == null) return;
            spk.SetMasterVolumeLevelScalar(Math.Max(0, Math.Min(100, pct)) / 100f, ref ctx);
            if (pct > 0) spk.SetMute(false, ref ctx);
        }

        static void ToggleSpeaker()
        {
            var spk = GetVol(eRender, eConsole);
            if (spk == null) return;
            bool m;
            spk.GetMute(out m);
            spk.SetMute(!m, ref ctx);
        }

        // ---------- qué app usa cámara / micrófono (registro de privacidad de Windows) ----------
        static bool InUseKey(RegistryKey k)
        {
            if (k == null) return false;
            object start = k.GetValue("LastUsedTimeStart"), stop = k.GetValue("LastUsedTimeStop");
            if (start == null || stop == null) return false;
            try { return Convert.ToInt64(stop) == 0 && Convert.ToInt64(start) != 0; } catch { return false; }
        }

        static string InUse(string capability)
        {
            try
            {
                using (var root = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\" + capability))
                {
                    if (root == null) return null;
                    foreach (var name in root.GetSubKeyNames())
                    {
                        using (var sub = root.OpenSubKey(name))
                        {
                            if (sub == null) continue;
                            if (name == "NonPackaged")
                            {
                                foreach (var app in sub.GetSubKeyNames())
                                    using (var k = sub.OpenSubKey(app)) if (InUseKey(k)) return app;
                            }
                            else if (InUseKey(sub)) return name;
                        }
                    }
                }
            }
            catch { }
            return null;
        }

        static string AppFromKey(string key)
        {
            if (key == null) return null;
            var k = key.ToLowerInvariant();
            if (k.Contains("chrome.exe") || k.Contains("msedge.exe")) return "meet";
            if (k.Contains("zoom")) return "zoom";
            if (k.Contains("teams")) return "teams";
            return null;
        }

        static string MeetingApp()
        {
            return AppFromKey(InUse("webcam")) ?? AppFromKey(InUse("microphone"));
        }

        static string State()
        {
            var mic = GetVol(eCapture, eCommunications) ?? GetVol(eCapture, eConsole);
            var spk = GetVol(eRender, eConsole);
            bool micMuted = false, spkMuted = false;
            float vol = 0;
            if (mic != null) mic.GetMute(out micMuted);
            if (spk != null) { spk.GetMute(out spkMuted); spk.GetMasterVolumeLevelScalar(out vol); }
            string meeting = MeetingApp();
            string sp = SpotifyTitle();
            return string.Format(CultureInfo.InvariantCulture,
                "{{\"ok\":true,\"hasMic\":{0},\"micMuted\":{1},\"vol\":{2},\"spkMuted\":{3},\"camOn\":{4},\"meeting\":{5},\"spotify\":{6},\"battery\":{7},\"bright\":{8},\"light\":{9}}}",
                mic != null ? "true" : "false", micMuted ? "true" : "false", (int)Math.Round(vol * 100),
                spkMuted ? "true" : "false", InUse("webcam") != null ? "true" : "false",
                meeting == null ? "null" : "\"" + meeting + "\"",
                sp == null ? "null" : "\"" + Json(sp) + "\"", Battery(),
                GetBright() < 0 ? "null" : GetBright().ToString(), LightTheme());
        }

        static string Json(string s)
        {
            var sb = new StringBuilder();
            foreach (char c in s)
            {
                if (c == '"' || c == '\\') sb.Append('\\').Append(c);
                else if (c < 0x20) sb.AppendFormat("\\u{0:x4}", (int)c);
                else sb.Append(c);
            }
            return sb.ToString();
        }

        // Título de la ventana principal de Spotify: "Artista - Tema" mientras suena,
        // "Spotify ..." en pausa. Incluye la ventana oculta (Spotify minimizado a la bandeja).
        static string SpotifyTitle()
        {
            procNames.Clear();
            string found = null;
            EnumWindows(delegate (IntPtr h, IntPtr l)
            {
                var cb = new StringBuilder(64);
                GetClassName(h, cb, 64);
                if (cb.ToString() != "Chrome_WidgetWin_1") return true;
                uint pid;
                GetWindowThreadProcessId(h, out pid);
                if (!string.Equals(ProcName(pid), "Spotify", StringComparison.OrdinalIgnoreCase)) return true;
                var sb = new StringBuilder(512);
                GetWindowText(h, sb, 512);
                if (sb.Length == 0) return true;
                found = sb.ToString();
                return false;
            }, IntPtr.Zero);
            return found;
        }

        // ---------- ventanas ----------
        static Dictionary<uint, string> procNames = new Dictionary<uint, string>();
        static string ProcName(uint pid)
        {
            string n;
            if (procNames.TryGetValue(pid, out n)) return n;
            try { n = Process.GetProcessById((int)pid).ProcessName; } catch { n = ""; }
            procNames[pid] = n;
            return n;
        }

        // Devuelve la primera ventana visible (en orden Z, de arriba hacia abajo) que cumpla los filtros.
        static IntPtr FindWin(string proc, string titleContains, string titlePrefix, string className)
        {
            procNames.Clear();
            IntPtr found = IntPtr.Zero;
            EnumWindows(delegate (IntPtr h, IntPtr l)
            {
                if (!IsWindowVisible(h)) return true;
                var sb = new StringBuilder(512);
                GetWindowText(h, sb, 512);
                string title = sb.ToString();
                if (title.Length == 0) return true;
                if (GetWindow(h, 4) != IntPtr.Zero) return true; // GW_OWNER: descartar popups con dueño
                uint pid;
                GetWindowThreadProcessId(h, out pid);
                if (!string.Equals(ProcName(pid), proc, StringComparison.OrdinalIgnoreCase)) return true;
                if (!string.IsNullOrEmpty(titleContains) && title.IndexOf(titleContains, StringComparison.OrdinalIgnoreCase) < 0) return true;
                if (!string.IsNullOrEmpty(titlePrefix) && !title.StartsWith(titlePrefix, StringComparison.OrdinalIgnoreCase)) return true;
                if (!string.IsNullOrEmpty(className))
                {
                    var cb = new StringBuilder(256);
                    GetClassName(h, cb, 256);
                    if (cb.ToString() != className) return true;
                }
                found = h;
                return false;
            }, IntPtr.Zero);
            return found;
        }

        static bool Front(IntPtr h)
        {
            if (h == IntPtr.Zero) return false;
            IntPtr fg = GetForegroundWindow();
            uint dummy;
            uint fgThread = GetWindowThreadProcessId(fg, out dummy);
            uint me = GetCurrentThreadId();
            bool attached = fgThread != 0 && fgThread != me && AttachThreadInput(me, fgThread, true);
            if (IsIconic(h)) ShowWindow(h, 9); // SW_RESTORE
            BringWindowToTop(h);
            SetForegroundWindow(h);
            if (attached) AttachThreadInput(me, fgThread, false);
            if (GetForegroundWindow() != h)
            {
                keybd_event(0x12, 0, 0, UIntPtr.Zero); // ALT abajo: habilita el cambio de foco
                SetForegroundWindow(h);
                keybd_event(0x12, 0, 2, UIntPtr.Zero);
            }
            return GetForegroundWindow() == h;
        }

        static void MediaKey(byte vk)
        {
            keybd_event(vk, 0, 1, UIntPtr.Zero);
            keybd_event(vk, 0, 1 | 2, UIntPtr.Zero);
        }

        // Teclas que Windows espera como "extendidas" (Win, Impr Pant, flechas, etc.).
        static uint Ext(byte vk)
        {
            return (vk == 0x5B || vk == 0x5C || vk == 0x2C || (vk >= 0x21 && vk <= 0x28) || vk == 0x2D || vk == 0x2E) ? 1u : 0u;
        }

        static void Combo(params byte[] vks)
        {
            foreach (var vk in vks) keybd_event(vk, 0, Ext(vk), UIntPtr.Zero);
            Thread.Sleep(30);
            for (int i = vks.Length - 1; i >= 0; i--) keybd_event(vks[i], 0, Ext(vks[i]) | 2, UIntPtr.Zero);
        }

        static void Open(string target, string args)
        {
            var psi = new ProcessStartInfo(target);
            if (!string.IsNullOrEmpty(args)) psi.Arguments = args;
            psi.UseShellExecute = true;
            Process.Start(psi);
        }

        // Atajo de cámara de cada app. La ventana de la reunión tiene que recibir el foco.
        static string CamKey(string app)
        {
            IntPtr prev = GetForegroundWindow();
            IntPtr w = IntPtr.Zero;
            byte[] keys = null;
            if (app == "zoom")
            {
                w = FindWin("Zoom", null, null, "ZPContentViewWndClass");
                if (w == IntPtr.Zero) w = FindWin("Zoom", "Zoom", null, null);
                keys = new byte[] { 0x12, 0x56 };          // Alt+V
            }
            else if (app == "teams")
            {
                w = FindWin("ms-teams", null, null, null);
                keys = new byte[] { 0x11, 0x10, 0x4F };    // Ctrl+Shift+O
            }
            else if (app == "meet")
            {
                w = FindWin("chrome", null, "Meet", null);
                if (w == IntPtr.Zero) w = FindWin("msedge", null, "Meet", null);
                keys = new byte[] { 0x11, 0x45 };          // Ctrl+E
            }
            if (w == IntPtr.Zero) return "{\"ok\":false,\"error\":\"no-window\"}";
            if (!Front(w)) return "{\"ok\":false,\"error\":\"no-focus\"}";
            Thread.Sleep(150);
            Combo(keys);
            Thread.Sleep(150);
            if (prev != IntPtr.Zero && prev != w) Front(prev);
            return "{\"ok\":true}";
        }

        [STAThread]
        static void Main()
        {
            string line;
            while ((line = Console.ReadLine()) != null)
            {
                string reply;
                try
                {
                    var p = line.Split('\t');
                    Func<int, string> arg = i => p.Length > i ? p[i] : "";
                    switch (p[0])
                    {
                        case "state": reply = State(); break;
                        case "mic": ToggleMic(); reply = State(); break;
                        // Mismo salto que las teclas de volumen de Windows (2%), redondeado para no acumular decimales.
                        case "vol+": StepVolumePct(2); reply = State(); break;
                        case "vol-": StepVolumePct(-2); reply = State(); break;
                        case "mute": ToggleSpeaker(); reply = State(); break;
                        case "volset": SetVolume(int.Parse(arg(1))); reply = State(); break;
                        case "theme": ToggleTheme(); reply = State(); break;
                        case "locked": reply = "{\"ok\":true,\"locked\":" + (SessionLocked() ? "true" : "false") + "}"; break;
                        case "themerefresh": NotifyTheme(); reply = State(); break;   // reaplica el modo actual
                        case "play": MediaKey(0xB3); reply = "{\"ok\":true}"; break;
                        case "next": MediaKey(0xB0); reply = "{\"ok\":true}"; break;
                        case "prev": MediaKey(0xB1); reply = "{\"ok\":true}"; break;
                        case "lock": LockWorkStation(); reply = "{\"ok\":true}"; break;
                        case "bright": SetBright(int.Parse(arg(1))); reply = State(); break;
                        case "brightstep":
                        {
                            brightAt = DateTime.MinValue;                   // leer valor real antes de sumar
                            int cur = GetBright();
                            if (cur >= 0) SetBright(cur + int.Parse(arg(1)));
                            reply = State();
                            break;
                        }
                        // keys <vk,vk,...>: combinación de teclas (ej. 91,16,83 = Win+Shift+S)
                        case "keys":
                        {
                            var vks = Array.ConvertAll(arg(1).Split(','), x => (byte)int.Parse(x.Trim()));
                            Combo(vks);
                            reply = "{\"ok\":true}";
                            break;
                        }
                        case "open": Open(arg(1), arg(2)); reply = "{\"ok\":true}"; break;
                        case "meeting":
                            var m = MeetingApp();
                            reply = "{\"ok\":true,\"meeting\":" + (m == null ? "null" : "\"" + m + "\"") + "}";
                            break;
                        case "cam": reply = CamKey(arg(1)); break;
                        // focus <proc> <titleContains> <target> <args>: enfoca si existe, si no abre
                        case "focus":
                        {
                            var w = FindWin(arg(1), arg(2), null, null);
                            if (w != IntPtr.Zero && Front(w)) reply = "{\"ok\":true,\"focused\":true}";
                            else { Open(arg(3), arg(4)); reply = "{\"ok\":true,\"focused\":false}"; }
                            break;
                        }
                        // front <proc> [titlePrefix]: trae al frente la ventana de arriba de ese proceso
                        case "front":
                            reply = Front(FindWin(arg(1), null, arg(2), null)) ? "{\"ok\":true}" : "{\"ok\":false}";
                            break;
                        default: reply = "{\"ok\":false,\"error\":\"unknown\"}"; break;
                    }
                }
                catch (Exception ex)
                {
                    reply = "{\"ok\":false,\"error\":\"" + ex.Message.Replace("\\", "/").Replace("\"", "'").Replace("\r", " ").Replace("\n", " ") + "\"}";
                }
                Console.WriteLine(reply);
                Console.Out.Flush();
            }
        }
    }
}
