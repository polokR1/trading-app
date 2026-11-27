param(
    [Parameter(Mandatory = $true)][ValidateSet('bybit-demo', 'live', 'demo-trading', 'live-trading')][string]$Environment,
    [Parameter(Mandatory = $true)][ValidateSet('save', 'remove', 'status')][string]$Action,
    [ValidateSet('pl', 'en')][string]$Language = 'pl'
)
$ErrorActionPreference = 'Stop'

try {
    Microsoft.PowerShell.Utility\Add-Type -AssemblyName System.Windows.Forms, System.Drawing
    Microsoft.PowerShell.Utility\Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

public static class PoloqPCredentialSettings
{
    private const uint GenericCredential = 1;
    private const int ErrorNotFound = 1168;
    private const int MaxTokenLength = 128;

    [StructLayout(LayoutKind.Sequential)]
    private struct CREDENTIALW
    {
        public uint Flags;
        public uint Type;
        public IntPtr TargetName;
        public IntPtr Comment;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
        public uint CredentialBlobSize;
        public IntPtr CredentialBlob;
        public uint Persist;
        public uint AttributeCount;
        public IntPtr Attributes;
        public IntPtr TargetAlias;
        public IntPtr UserName;
    }

    [DllImport("Advapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CredReadW(string targetName, uint type, uint flags, out IntPtr credential);

    [DllImport("Advapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CredWriteW(ref CREDENTIALW credential, uint flags);

    [DllImport("Advapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CredDeleteW(string targetName, uint type, uint flags);

    [DllImport("Advapi32.dll", ExactSpelling = true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern void CredFree(IntPtr buffer);

    private static string Text(bool english, string polish, string translated)
    {
        return english ? translated : polish;
    }

    private static bool IsToken(string value)
    {
        if (String.IsNullOrEmpty(value) || value.Length > MaxTokenLength) return false;
        foreach (char character in value)
            if (character < '!' || character > '~') return false;
        return true;
    }

    private static bool Exists(string target)
    {
        IntPtr pointer;
        if (!CredReadW(target, GenericCredential, 0, out pointer))
        {
            if (Marshal.GetLastWin32Error() == ErrorNotFound) return false;
            throw new InvalidOperationException();
        }
        try
        {
            CREDENTIALW credential = (CREDENTIALW)Marshal.PtrToStructure(pointer, typeof(CREDENTIALW));
            if (credential.CredentialBlob != IntPtr.Zero && credential.CredentialBlobSize <= 2560)
                for (int index = 0; index < (int)credential.CredentialBlobSize; index++)
                    Marshal.WriteByte(credential.CredentialBlob, index, 0);
            return true;
        }
        finally { CredFree(pointer); }
    }

    private static bool Save(string target, string key, string secret)
    {
        IntPtr targetPointer = IntPtr.Zero;
        IntPtr keyPointer = IntPtr.Zero;
        IntPtr blobPointer = IntPtr.Zero;
        int blobLength = secret.Length * sizeof(char);
        try
        {
            targetPointer = Marshal.StringToCoTaskMemUni(target);
            keyPointer = Marshal.StringToCoTaskMemUni(key);
            blobPointer = Marshal.StringToCoTaskMemUni(secret);
            CREDENTIALW credential = new CREDENTIALW {
                Type = GenericCredential, TargetName = targetPointer, UserName = keyPointer,
                CredentialBlob = blobPointer, CredentialBlobSize = (uint)blobLength,
                Persist = 2
            };
            return CredWriteW(ref credential, 0);
        }
        finally
        {
            if (targetPointer != IntPtr.Zero) Marshal.FreeCoTaskMem(targetPointer);
            if (keyPointer != IntPtr.Zero) Marshal.ZeroFreeCoTaskMemUnicode(keyPointer);
            if (blobPointer != IntPtr.Zero) Marshal.ZeroFreeCoTaskMemUnicode(blobPointer);
        }
    }

    private static Label MakeLabel(string text, int top, int height)
    {
        return new Label {
            Text = text, Left = 22, Top = top, Width = 544, Height = height,
            AutoEllipsis = false
        };
    }

    private static string SaveDialog(string target, string name, bool english, bool trading, bool isLive)
    {
        using (Form dialog = new Form())
        using (TextBox apiKey = new TextBox())
        using (TextBox secret = new TextBox())
        using (CheckBox visibility = new CheckBox())
        using (Button save = new Button())
        using (Button cancel = new Button())
        {
            dialog.Text = "PoloqP Trading AI - " + name + (trading ? " Trading API" : " API");
            dialog.ClientSize = new Size(590, 406);
            dialog.Font = new Font("Segoe UI", 10F);
            dialog.FormBorderStyle = FormBorderStyle.FixedDialog;
            dialog.MaximizeBox = false;
            dialog.MinimizeBox = false;
            dialog.StartPosition = FormStartPosition.CenterScreen;
            dialog.AutoScaleMode = AutoScaleMode.Dpi;
            string instruction = trading
                ? Text(english,
                    "W " + name + " utworz klucz HMAC do zapisu. Zaznacz Spot Trade dla Spot lub Contract Trade (Order i Position) dla Futures."
                    + (isLive ? " Zlecenia Live obracaja rzeczywistymi srodkami." : " Tryb Demo uzywa wirtualnych srodkow."),
                    "Create a trading-enabled HMAC key in " + name + ". Enable Spot Trade for Spot or Contract Trade (Order and Position) for Futures."
                    + (isLive ? " Live orders use real funds." : " Demo uses virtual funds."))
                : Text(english,
                    "Wklej klucz HMAC i sekret z " + name + ". Podglad obsluguje klucze tylko do odczytu i klucze z uprawnieniem handlu. Korzysta z odczytu danych.",
                    "Paste the HMAC key and secret from " + name + ". Account viewing supports read-only and trading-enabled keys. It uses data reads.");
            dialog.Controls.Add(MakeLabel(instruction, 18, 58));
            string afterSave = trading
                ? Text(english,
                    "Dane sa zapisywane w Menedzerze poswiadczen Windows. Po zapisaniu sprawdz polaczenie w zakladce Automat Bybit.",
                    "Credentials are stored in Windows Credential Manager. After saving, check the connection on the Bybit automation tab.")
                : Text(english,
                    "Dane sa zapisywane w Menedzerze poswiadczen Windows dla tego uzytkownika. Po zapisaniu uzyj przycisku Sprawdz polaczenie w aplikacji.",
                    "Credentials are stored in Windows Credential Manager for this user. After saving, use Check connection in the application.");
            dialog.Controls.Add(MakeLabel(afterSave, 78, 58));
            dialog.Controls.Add(MakeLabel("API Key", 145, 25));
            apiKey.SetBounds(22, 173, 544, 30);
            apiKey.MaxLength = MaxTokenLength;
            apiKey.UseSystemPasswordChar = true;
            apiKey.ShortcutsEnabled = true;
            dialog.Controls.Add(apiKey);
            dialog.Controls.Add(MakeLabel("API Secret", 212, 25));
            secret.SetBounds(22, 240, 544, 30);
            secret.MaxLength = MaxTokenLength;
            secret.UseSystemPasswordChar = true;
            dialog.Controls.Add(secret);
            visibility.Text = Text(english, "Pokaz wpisane dane", "Show entered credentials");
            visibility.SetBounds(22, 281, 420, 30);
            visibility.CheckedChanged += delegate {
                apiKey.UseSystemPasswordChar = !visibility.Checked;
                secret.UseSystemPasswordChar = !visibility.Checked;
            };
            dialog.Controls.Add(visibility);
            save.Text = Text(english, "Zapisz", "Save");
            save.SetBounds(322, 346, 115, 36);
            cancel.Text = Text(english, "Anuluj", "Cancel");
            cancel.SetBounds(451, 346, 115, 36);
            cancel.DialogResult = DialogResult.Cancel;
            dialog.Controls.Add(save);
            dialog.Controls.Add(cancel);
            dialog.CancelButton = cancel;
            dialog.AcceptButton = save;
            string outcome = "canceled";
            save.Click += delegate {
                if (!IsToken(apiKey.Text) || !IsToken(secret.Text))
                {
                    MessageBox.Show(dialog, Text(english,
                        "Klucz i sekret musza zawierac od 1 do 128 znakow ASCII bez spacji.",
                        "The key and secret must contain 1 to 128 printable ASCII characters without spaces."),
                        "PoloqP", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    return;
                }
                if (!Save(target, apiKey.Text, secret.Text))
                {
                    MessageBox.Show(dialog, Text(english,
                        "Windows nie zapisal danych. Sprawdz dostep do Menedzera poswiadczen i sprobuj ponownie.",
                        "Windows could not save the credentials. Check access to Credential Manager and try again."),
                        "PoloqP", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return;
                }
                outcome = "saved";
                dialog.DialogResult = DialogResult.OK;
                dialog.Close();
            };
            dialog.Shown += delegate { dialog.Activate(); apiKey.Focus(); };
            try { dialog.ShowDialog(); return outcome; }
            finally { apiKey.Clear(); secret.Clear(); }
        }
    }

    public static int Run(string environment, string action, string language)
    {
        bool english = language == "en";
        bool trading = environment == "demo-trading" || environment == "live-trading";
        bool isLive = environment == "live" || environment == "live-trading";
        string name = isLive ? "Bybit Global Live" : "Bybit Global Demo";
        string target;
        if (environment == "live") target = "PoloqP/BybitLive/ReadOnly";
        else if (environment == "live-trading") target = "PoloqP/BybitLive/Trading";
        else if (environment == "demo-trading") target = "PoloqP/BybitDemo/Trading";
        else if (environment == "bybit-demo") target = "PoloqP/BybitDemo/ReadOnly";
        else throw new InvalidOperationException();
        string result;
        if (action == "status") result = Exists(target) ? "present" : "missing";
        else if (action == "save") result = SaveDialog(target, name, english, trading, isLive);
        else if (action == "remove")
        {
            DialogResult confirm = MessageBox.Show(Text(english,
                "Usunac zapisany klucz API " + name + (trading ? " Trading" : "") + " z tego komputera?",
                "Remove the saved " + name + (trading ? " Trading" : "") + " API key from this computer?"),
                "PoloqP Trading AI", MessageBoxButtons.YesNo, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2);
            if (confirm != DialogResult.Yes) result = "canceled";
            else
            {
                if (!CredDeleteW(target, GenericCredential, 0) && Marshal.GetLastWin32Error() != ErrorNotFound)
                    throw new InvalidOperationException();
                result = "removed";
            }
        }
        else throw new InvalidOperationException();
        byte[] output = Encoding.ASCII.GetBytes(result + "\n");
        using (var stream = Console.OpenStandardOutput()) stream.Write(output, 0, output.Length);
        return 0;
    }
}
'@
    exit [PoloqPCredentialSettings]::Run($Environment, $Action, $Language)
} catch {
    exit 12
}
