param(
    [ValidateSet('bybit-demo', 'live', 'demo-trading', 'live-trading')][string]$Environment = 'bybit-demo'
)
$ErrorActionPreference = 'Stop'

try {
    Microsoft.PowerShell.Utility\Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class PoloqPDemoCredential
{
    private const uint GenericCredential = 1;
    private const int ErrorNotFound = 1168;
    private const int Missing = 10;
    private const int Invalid = 11;
    private const int Unavailable = 12;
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

    [DllImport("Advapi32.dll", ExactSpelling = true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern void CredFree(IntPtr buffer);

    public static int Read(string environment)
    {
        string target;
        if (environment == "live") target = "PoloqP/BybitLive/ReadOnly";
        else if (environment == "live-trading") target = "PoloqP/BybitLive/Trading";
        else if (environment == "demo-trading") target = "PoloqP/BybitDemo/Trading";
        else if (environment == "bybit-demo") target = "PoloqP/BybitDemo/ReadOnly";
        else return Unavailable;
        IntPtr pointer;
        if (!CredReadW(target, GenericCredential, 0, out pointer))
            return Marshal.GetLastWin32Error() == ErrorNotFound ? Missing : Unavailable;

        try
        {
            return WriteCredential((CREDENTIALW)Marshal.PtrToStructure(pointer, typeof(CREDENTIALW)));
        }
        finally
        {
            CredFree(pointer);
        }
    }

    private static int WriteCredential(CREDENTIALW credential)
    {
        uint byteLength = credential.CredentialBlobSize;
        if (credential.UserName == IntPtr.Zero || credential.CredentialBlob == IntPtr.Zero ||
            byteLength == 0 || byteLength % sizeof(char) != 0 || byteLength > (MaxTokenLength + 1) * sizeof(char))
            return Invalid;

        // The password for this entry is UTF-16. The byte length may include a trailing NUL.
        int chars = (int)byteLength / sizeof(char);
        if (Marshal.ReadInt16(credential.CredentialBlob, (int)byteLength - sizeof(char)) == 0)
            chars--;
        string key = Marshal.PtrToStringUni(credential.UserName);
        string secret = Marshal.PtrToStringUni(credential.CredentialBlob, chars);
        if (!IsToken(key) || !IsToken(secret)) return Invalid;

        // Send the values through the private stdout pipe without PowerShell's console formatting.
        byte[] output = new byte[key.Length + secret.Length + 2];
        try
        {
            Encoding.ASCII.GetBytes(key, 0, key.Length, output, 0);
            output[key.Length] = (byte)'\n';
            Encoding.ASCII.GetBytes(secret, 0, secret.Length, output, key.Length + 1);
            output[output.Length - 1] = (byte)'\n';
            using (var pipe = Console.OpenStandardOutput()) pipe.Write(output, 0, output.Length);
            return 0;
        }
        finally
        {
            Array.Clear(output, 0, output.Length);
        }
    }

    private static bool IsToken(string value)
    {
        if (String.IsNullOrEmpty(value) || value.Length > MaxTokenLength) return false;
        foreach (char c in value)
            if (c < '!' || c > '~') return false;
        return true;
    }
}
'@
    exit [PoloqPDemoCredential]::Read($Environment)
} catch {
    exit 12
}
