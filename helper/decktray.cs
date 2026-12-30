// Tablet Deck: ícono en la bandeja de Windows.
// - Arranca el servidor del deck (node server.js) si no está corriendo y lo vuelve a levantar si se cae.
// - El ícono muestra el estado: normal = todo bien, con punto naranja = tablet sin conectar, gris = servidor caído.
// - Clic derecho: estado, reiniciar el servidor, abrir el log y Salir (detiene el deck y cierra el ícono).
// Compilar (C# 5, el compilador que trae Windows):
//   csc /target:winexe /optimize /win32icon:helper\deck.ico /r:System.Windows.Forms.dll /r:System.Drawing.dll
//       /r:System.Management.dll /out:helper\decktray.exe helper\decktray.cs
using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Management;
using System.Net;
using System.Reflection;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("Tablet Deck")]
[assembly: AssemblyProduct("Tablet Deck")]

namespace TabletDeck
{
    class Tray : ApplicationContext
    {
        static readonly string Dir = Path.GetDirectoryName(Path.GetDirectoryName(Application.ExecutablePath));
        const int Port = 8777;

        NotifyIcon icon;
        ToolStripMenuItem statusItem;
        Icon icOk, icNoTablet, icDown;
        SynchronizationContext ui;
        System.Threading.Timer timer;
        int fails = 0;
        DateTime lastStart = DateTime.MinValue;
        bool stopping = false;
        string lastState = null;

        Tray()
        {
            ui = new WindowsFormsSynchronizationContext();
            var baseIcon = new Icon(Path.Combine(Dir, @"helper\deck.ico"), SystemInformation.SmallIconSize);
            var bmp = baseIcon.ToBitmap();
            icOk = baseIcon;
            icNoTablet = MakeIcon(bmp, false, Color.FromArgb(247, 135, 0));
            icDown = MakeIcon(bmp, true, Color.FromArgb(229, 72, 77));

            var menu = new ContextMenuStrip();
            statusItem = new ToolStripMenuItem("Buscando el servidor…") { Enabled = false };
            menu.Items.Add(statusItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("Reiniciar el deck", null, delegate { Restart(); });
            menu.Items.Add("Abrir el log", null, delegate { OpenLog(); });
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("Salir", null, delegate { Quit(); });

            icon = new NotifyIcon { Icon = icDown, Text = "Tablet Deck: iniciando…", ContextMenuStrip = menu, Visible = true };
            icon.MouseClick += delegate (object s, MouseEventArgs e)
            {
                if (e.Button == MouseButtons.Left)
                    icon.ShowBalloonTip(3000, "Tablet Deck", statusItem.Text, ToolTipIcon.None);
            };

            if (!Ping()) StartServer();
            timer = new System.Threading.Timer(delegate { Check(); }, null, 1500, 5000);
        }

        // ---------- estado ----------
        static bool Ping()
        {
            try { return Get("/api/ping", null).Contains("tablet-deck"); } catch { return false; }
        }

        static string Get(string path, string token)
        {
            var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + Port + path);
            req.Timeout = 2000; req.ReadWriteTimeout = 2000; req.Proxy = null;
            if (token != null) req.Headers["X-Deck-Token"] = token;
            using (var res = req.GetResponse())
            using (var sr = new StreamReader(res.GetResponseStream())) return sr.ReadToEnd();
        }

        void Check()
        {
            if (stopping) return;
            string state;
            if (Ping())
            {
                fails = 0;
                bool tablet = false;
                try
                {
                    var token = File.ReadAllText(Path.Combine(Dir, "token.txt")).Trim();
                    tablet = !Get("/api/state", token).Contains("\"tablet\":null");
                }
                catch { }
                state = tablet ? "ok" : "notablet";
            }
            else
            {
                fails++;
                state = "down";
                // Caído 3 chequeos seguidos (~15 s) y sin un arranque reciente: volver a levantarlo.
                if (fails >= 3 && (DateTime.Now - lastStart).TotalSeconds > 30) StartServer();
            }
            if (state == lastState) return;
            lastState = state;
            ui.Post(delegate { Show(state); }, null);
        }

        void Show(string state)
        {
            if (state == "ok") { icon.Icon = icOk; Set("Funcionando · tablet conectada"); }
            else if (state == "notablet") { icon.Icon = icNoTablet; Set("Funcionando · tablet sin conectar"); }
            else { icon.Icon = icDown; Set("Servidor detenido · reintentando"); }
        }

        void Set(string text)
        {
            statusItem.Text = text;
            icon.Text = "Tablet Deck: " + text;
        }

        // ---------- servidor ----------
        void StartServer()
        {
            lastStart = DateTime.Now;
            var psi = new ProcessStartInfo("cmd.exe",
                "/c node \"" + Path.Combine(Dir, "server.js") + "\" > \"" + Path.Combine(Dir, "deck.log") + "\" 2>&1");
            psi.WorkingDirectory = Dir;
            psi.CreateNoWindow = true;
            psi.UseShellExecute = false;
            psi.WindowStyle = ProcessWindowStyle.Hidden;
            try { Process.Start(psi); } catch { }
        }

        static void StopServer()
        {
            try
            {
                using (var q = new ManagementObjectSearcher("SELECT ProcessId, CommandLine FROM Win32_Process WHERE Name='node.exe'"))
                    foreach (ManagementObject p in q.Get())
                    {
                        var cl = (p["CommandLine"] as string) ?? "";
                        if (cl.IndexOf("tablet-deck", StringComparison.OrdinalIgnoreCase) >= 0 && cl.IndexOf("server.js", StringComparison.OrdinalIgnoreCase) >= 0)
                            try { Process.GetProcessById(Convert.ToInt32(p["ProcessId"])).Kill(); } catch { }
                    }
            }
            catch { }
            foreach (var name in new[] { "deckhelper", "mediahelper" })
                foreach (var p in Process.GetProcessesByName(name)) try { p.Kill(); } catch { }
        }

        void Restart()
        {
            stopping = true;
            StopServer();
            Thread.Sleep(1500);
            StartServer();
            fails = 0; lastState = null;
            stopping = false;
            Show("down");
            Set("Reiniciando…");
        }

        void OpenLog()
        {
            try { Process.Start("notepad.exe", "\"" + Path.Combine(Dir, "deck.log") + "\""); } catch { }
        }

        void Quit()
        {
            stopping = true;
            if (timer != null) timer.Dispose();
            StopServer();
            icon.Visible = false;
            icon.Dispose();
            ExitThread();
        }

        // ---------- íconos de estado ----------
        static Icon MakeIcon(Bitmap src, bool gray, Color dot)
        {
            var bmp = new Bitmap(src.Width, src.Height);
            using (var g = Graphics.FromImage(bmp))
            {
                if (gray)
                {
                    var cm = new ColorMatrix(new float[][] {
                        new float[] { .3f, .3f, .3f, 0, 0 }, new float[] { .59f, .59f, .59f, 0, 0 },
                        new float[] { .11f, .11f, .11f, 0, 0 }, new float[] { 0, 0, 0, 1, 0 }, new float[] { 0, 0, 0, 0, 1 } });
                    var ia = new ImageAttributes(); ia.SetColorMatrix(cm);
                    g.DrawImage(src, new Rectangle(0, 0, src.Width, src.Height), 0, 0, src.Width, src.Height, GraphicsUnit.Pixel, ia);
                }
                else g.DrawImage(src, 0, 0, src.Width, src.Height);
                g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
                int d = Math.Max(6, src.Width / 2);
                var r = new Rectangle(src.Width - d, src.Height - d, d - 1, d - 1);
                using (var b = new SolidBrush(dot)) g.FillEllipse(b, r);
                using (var p = new Pen(Color.FromArgb(18, 18, 18), 1)) g.DrawEllipse(p, r);
            }
            return Icon.FromHandle(bmp.GetHicon());
        }

        [STAThread]
        static void Main()
        {
            bool first;
            using (var mutex = new Mutex(true, "TabletDeckTray", out first))
            {
                if (!first) return;   // ya hay un ícono corriendo
                Application.EnableVisualStyles();
                Application.Run(new Tray());
            }
        }
    }
}
