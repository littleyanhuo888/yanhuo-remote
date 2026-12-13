//go:build windows

package notify

import (
	"os"
	"runtime"

	"golang.org/x/sys/windows"
)

// restrictFileOwnerOnly applies the closest real Windows equivalent of a
// owner-only 0600 file. Go's portable mode bits do not alter NTFS DACLs, so
// chmod alone would leave inherited group/user ACEs able to read notification
// secrets on a multi-user Windows host. This function replaces the file DACL
// with one non-inherited full-control ACE for the current process token user.
// Administrators/system services can still use Windows privilege mechanisms,
// just as root can read a Unix 0600 file; ordinary inherited group access
// cannot.
func restrictFileOwnerOnly(path string) error {
	// Keep the portable mode bit intent as well. It is advisory on Windows but
	// useful for tools that surface Go-style modes and for non-NTFS filesystems.
	_ = os.Chmod(path, 0o600)

	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return err
	}
	ownerSID, err := user.User.Sid.Copy()
	if err != nil {
		return err
	}

	var pinner runtime.Pinner
	pinner.Pin(ownerSID)
	defer pinner.Unpin()

	trustee := windows.TRUSTEE{
		MultipleTrusteeOperation: windows.NO_MULTIPLE_TRUSTEE,
		TrusteeForm:              windows.TRUSTEE_IS_SID,
		TrusteeType:              windows.TRUSTEE_IS_USER,
		TrusteeValue:             windows.TrusteeValueFromSID(ownerSID),
	}
	entries := []windows.EXPLICIT_ACCESS{{
		AccessPermissions: windows.ACCESS_MASK(windows.GENERIC_ALL),
		AccessMode:        windows.GRANT_ACCESS,
		Inheritance:       windows.NO_INHERITANCE,
		Trustee:           trustee,
	}}
	acl, err := windows.ACLFromEntries(entries, nil)
	if err != nil {
		return err
	}
	pinner.Pin(acl)

	// PROTECTED removes inherited ACEs instead of merging them back into the
	// replacement DACL. NO_INHERITANCE above applies to future children; this is
	// a file leaf, so the important part is that the only explicit ACE is the
	// current owner.
	return windows.SetNamedSecurityInfo(
		path,
		windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION,
		nil,
		nil,
		acl,
		nil,
	)
}
