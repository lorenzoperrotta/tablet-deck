// Media del deck: lee la sesión multimedia de Spotify (Windows GSMTC) y la controla.
// - stdout: una línea JSON por cambio de estado; cuando cambia la tapa incluye "art" (base64).
// - stdin: "play" | "next" | "prev" (van directo a Spotify, no a la app que tenga el foco).
// Sin System.Runtime.WindowsRuntime: las operaciones asíncronas de WinRT se esperan por polling.
using System;
using System.Collections.Concurrent;
using System.IO;
using System.Text;
using System.Threading;
using Windows.Devices.Radios;
using Windows.Foundation;
using Windows.Media.Control;
using Windows.Storage.Streams;

static class MediaHelper
{
    static GlobalSystemMediaTransportControlsSessionManager mgr;

    static T Wait<T>(IAsyncOperation<T> op, int timeoutMs = 3000)
    {
        int waited = 0;
        while (op.Status == AsyncStatus.Started && waited < timeoutMs) { Thread.Sleep(10); waited += 10; }
        if (op.Status != AsyncStatus.Completed) throw new Exception("op " + op.Status);
        return op.GetResults();
    }

    // ---------- Bluetooth (radio de Windows) ----------
    static Radio bt;
    static DateTime btTried = DateTime.MinValue;
    static Radio Bt()
    {
        if (bt == null && (DateTime.Now - btTried).TotalSeconds > 30)
        {
            btTried = DateTime.Now;
            try
            {
                Wait(Radio.RequestAccessAsync());
                foreach (var r in Wait(Radio.GetRadiosAsync()))
                    if (r.Kind == RadioKind.Bluetooth) { bt = r; break; }
            }
            catch { }
        }
        return bt;
    }
    static string BtState()
    {
        var r = Bt();
        if (r == null) return "null";
        return r.State == RadioState.On ? "\"on\"" : "\"off\"";
    }

    static GlobalSystemMediaTransportControlsSession Session()
    {
        foreach (var x in mgr.GetSessions())
            if (x.SourceAppUserModelId.IndexOf("Spotify", StringComparison.OrdinalIgnoreCase) >= 0) return x;
        return mgr.GetCurrentSession();
    }

    static string J(string s)
    {
        if (s == null) return "\"\"";
        var sb = new StringBuilder("\"");
        foreach (char c in s)
        {
            if (c == '"' || c == '\\') sb.Append('\\').Append(c);
            else if (c < 0x20) sb.AppendFormat("\\u{0:x4}", (int)c);
            else sb.Append(c);
        }
        return sb.Append('"').ToString();
    }

    static string ReadArt(IRandomAccessStreamReference thumb)
    {
        if (thumb == null) return "";
        try
        {
            var ras = Wait(thumb.OpenReadAsync());
            uint size = (uint)ras.Size;
            if (size == 0 || size > 4 * 1024 * 1024) return "";
            var reader = new DataReader(ras);
            uint got = Wait(reader.LoadAsync(size));
            var bytes = new byte[got];
            reader.ReadBytes(bytes);
            reader.Dispose();
            ras.Dispose();
            return Convert.ToBase64String(bytes);
        }
        catch { return ""; }
    }

    static void Main()
    {
        var stdout = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
        stdout.AutoFlush = true;
        var cmds = new BlockingCollection<string>();
        var stdinThread = new Thread(() =>
        {
            var stdin = new StreamReader(Console.OpenStandardInput());
            string l;
            while ((l = stdin.ReadLine()) != null) cmds.Add(l);
            cmds.CompleteAdding();                       // stdin cerrado: terminó el servidor
        });
        stdinThread.IsBackground = true;
        stdinThread.Start();

        mgr = Wait(GlobalSystemMediaTransportControlsSessionManager.RequestAsync(), 10000);
        string lastLine = "", lastKey = null, lastArt = null;
        int artRecheck = 0;

        while (true)
        {
            string cmd;
            if (cmds.TryTake(out cmd, 1000))
            {
                try
                {
                    if (cmd.StartsWith("seek "))
                    {
                        long ms;
                        var ss = Session();
                        if (ss != null && long.TryParse(cmd.Substring(5).Trim(), out ms))
                            Wait(ss.TryChangePlaybackPositionAsync(Math.Max(0, ms) * 10000L));   // ticks de 100 ns
                    }
                    if (cmd.Trim() == "shuffle" || cmd.Trim() == "repeat")
                    {
                        var ss = Session();
                        if (ss != null)
                        {
                            var pi = ss.GetPlaybackInfo();
                            if (cmd.Trim() == "shuffle")
                                Wait(ss.TryChangeShuffleActiveAsync(!(pi.IsShuffleActive ?? false)));
                            else
                            {
                                // Igual que Spotify: no repetir → repetir lista → repetir tema → no repetir
                                var cur = pi.AutoRepeatMode ?? Windows.Media.MediaPlaybackAutoRepeatMode.None;
                                var next = cur == Windows.Media.MediaPlaybackAutoRepeatMode.None ? Windows.Media.MediaPlaybackAutoRepeatMode.List
                                         : cur == Windows.Media.MediaPlaybackAutoRepeatMode.List ? Windows.Media.MediaPlaybackAutoRepeatMode.Track
                                         : Windows.Media.MediaPlaybackAutoRepeatMode.None;
                                Wait(ss.TryChangeAutoRepeatModeAsync(next));
                            }
                        }
                    }
                    if (cmd.Trim() == "bt")
                    {
                        var r = Bt();
                        if (r != null) Wait(r.SetStateAsync(r.State == RadioState.On ? RadioState.Off : RadioState.On), 8000);
                    }
                    var s = Session();
                    if (s != null)
                    {
                        switch (cmd.Trim())
                        {
                            case "play": Wait(s.TryTogglePlayPauseAsync()); break;
                            case "next": Wait(s.TrySkipNextAsync()); break;
                            case "prev": Wait(s.TrySkipPreviousAsync()); break;
                        }
                    }
                    Thread.Sleep(250);
                }
                catch { }
            }
            else if (cmds.IsCompleted) return;

            try
            {
                var s = Session();
                string app = null, title = "", artist = "", album = "";
                bool playing = false;
                string art = null;
                if (s != null)
                {
                    var p = Wait(s.TryGetMediaPropertiesAsync());
                    app = s.SourceAppUserModelId;
                    title = p.Title; artist = p.Artist; album = p.AlbumTitle;
                    playing = s.GetPlaybackInfo().PlaybackStatus == GlobalSystemMediaTransportControlsSessionPlaybackStatus.Playing;
                    var key = app + "|" + title + "|" + artist + "|" + album;
                    if (key != lastKey) { lastKey = key; art = ReadArt(p.Thumbnail); lastArt = art; artRecheck = 2; }
                    else if (artRecheck > 0 && --artRecheck == 0)
                    {
                        // Spotify a veces actualiza la tapa un instante después que el título: releerla.
                        var again = ReadArt(p.Thumbnail);
                        if (again != lastArt) { art = again; lastArt = again; }
                    }
                }
                // Avance: posición informada por la app + cuándo la informó (el servidor interpola).
                long pos = 0, dur = 0, upd = 0;
                string shuffle = "null", repeat = "null";
                if (s != null)
                {
                    try
                    {
                        var pi = s.GetPlaybackInfo();
                        if (pi.IsShuffleActive.HasValue) shuffle = pi.IsShuffleActive.Value ? "true" : "false";
                        if (pi.AutoRepeatMode.HasValue)
                            repeat = pi.AutoRepeatMode.Value == Windows.Media.MediaPlaybackAutoRepeatMode.Track ? "\"track\""
                                   : pi.AutoRepeatMode.Value == Windows.Media.MediaPlaybackAutoRepeatMode.List ? "\"list\"" : "\"off\"";
                    }
                    catch { }
                }
                if (s != null)
                {
                    try
                    {
                        var tl = s.GetTimelineProperties();
                        pos = (long)tl.Position.TotalMilliseconds;
                        dur = (long)(tl.EndTime - tl.StartTime).TotalMilliseconds;
                        upd = tl.LastUpdatedTime.ToUnixTimeMilliseconds();
                    }
                    catch { }
                }
                var line = "{\"app\":" + (app == null ? "null" : J(app)) + ",\"title\":" + J(title) + ",\"artist\":" + J(artist) +
                           ",\"album\":" + J(album) + ",\"playing\":" + (playing ? "true" : "false") + ",\"bt\":" + BtState() +
                           ",\"pos\":" + pos + ",\"dur\":" + dur + ",\"upd\":" + upd +
                           ",\"shuffle\":" + shuffle + ",\"repeat\":" + repeat;
                if (art != null) { stdout.WriteLine(line + ",\"art\":\"" + art + "\"}"); lastLine = line; }
                else if (line != lastLine) { stdout.WriteLine(line + "}"); lastLine = line; }
            }
            catch { }
        }
    }
}
