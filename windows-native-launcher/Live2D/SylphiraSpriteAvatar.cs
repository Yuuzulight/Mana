using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace Mana.NativeLauncher.Live2D;

// Owns the C ABI avatar and lends each BGRA frame to the UI thread only
// until the draw callback returns. The next update can reuse those pixels.
internal sealed class SylphiraSpriteAvatar : IDisposable
{
    private const string Library = "sylphira_ffi";
    private readonly AvatarHandle avatar;

    private SylphiraSpriteAvatar(AvatarHandle avatar)
    {
        this.avatar = avatar;
    }

    public static SylphiraSpriteAvatar? TryOpen(string directory, out string? problem)
    {
        problem = null;
        try
        {
            // Free accepts null. Resolve it before the library can hand us
            // a handle that an older or incomplete binary could not release.
            Free(0);
            var status = SpriteOpen(directory, out var avatar);
            if (status == 0 && !avatar.IsInvalid)
            {
                return new SylphiraSpriteAvatar(avatar);
            }

            using (avatar)
            {
                problem = ReadError();
            }
        }
        catch (DllNotFoundException)
        {
            // Existing installations and local builds may omit the library.
        }
        catch (Exception error) when (error is BadImageFormatException or EntryPointNotFoundException)
        {
            problem = error.Message;
        }
        return null;
    }

    public bool Update(AvatarState state, float open, float form)
    {
        var stateChanged = RequestsRedraw(SetState(avatar, (uint)state));
        var mouthChanged = RequestsRedraw(SetLipSync(avatar, open, form));
        return stateChanged || mouthChanged;
    }

    public void ReadFrame(Action<nint, int, int> draw)
    {
        var pixels = Frame(avatar, out var width, out var height);
        if (pixels == 0 || width is 0 or > 4096 || height is 0 or > 4096)
        {
            throw new InvalidOperationException("Sylphira did not return a valid sprite frame.");
        }
        try
        {
            draw(pixels, (int)width, (int)height);
        }
        finally
        {
            GC.KeepAlive(avatar);
        }
    }

    public void Dispose() => avatar.Dispose();

    private static bool RequestsRedraw(int status) => status switch
    {
        0 => false,
        1 => true,
        _ => throw new InvalidOperationException(ReadError()),
    };

    private static string ReadError() => Marshal.PtrToStringUTF8(LastError()) ?? "Sylphira could not render the sprite.";

    private sealed class AvatarHandle : SafeHandleZeroOrMinusOneIsInvalid
    {
        private AvatarHandle() : base(ownsHandle: true) { }

        protected override bool ReleaseHandle()
        {
            Free(handle);
            return true;
        }
    }

    [DllImport(Library, EntryPoint = "sylphira_sprite_open", CallingConvention = CallingConvention.Cdecl)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.AssemblyDirectory)]
    private static extern int SpriteOpen([MarshalAs(UnmanagedType.LPUTF8Str)] string directory, out AvatarHandle avatar);

    [DllImport(Library, EntryPoint = "sylphira_set_state", CallingConvention = CallingConvention.Cdecl)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.AssemblyDirectory)]
    private static extern int SetState(AvatarHandle avatar, uint state);

    [DllImport(Library, EntryPoint = "sylphira_set_lip_sync", CallingConvention = CallingConvention.Cdecl)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.AssemblyDirectory)]
    private static extern int SetLipSync(AvatarHandle avatar, float open, float form);

    [DllImport(Library, EntryPoint = "sylphira_frame", CallingConvention = CallingConvention.Cdecl)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.AssemblyDirectory)]
    private static extern nint Frame(AvatarHandle avatar, out uint width, out uint height);

    [DllImport(Library, EntryPoint = "sylphira_last_error", CallingConvention = CallingConvention.Cdecl)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.AssemblyDirectory)]
    private static extern nint LastError();

    [DllImport(Library, EntryPoint = "sylphira_free", CallingConvention = CallingConvention.Cdecl)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.AssemblyDirectory)]
    private static extern void Free(nint avatar);
}
