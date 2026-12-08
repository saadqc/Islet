Islet 0.1.15 adds a Git changes view for local and SSH repositories and improves window closing on macOS.

- Review staged, unstaged, untracked and branch changes. Switch between side-by-side and inline diffs with syntax highlighting, line numbers and change navigation.
- Open Git review from the Project explorer, MarinaShell, or the command line with `islet diff /path/to/repository`. MarinaShell can open a selected file directly in its staged or unstaged comparison.
- Open the working copy from a diff or return to your editor. Git review preserves unsaved editor buffers.
- Fixed a macOS crash when closing a window with the red close button. Closing a workspace with unsaved files shows progress while saving or writing recovery buffers, and keeps the window available if that operation fails.

Install using the Apple silicon DMG or Check for Updates. The preview requires macOS 13.5 or newer and uses ad-hoc signing. Automatic updates have separate cryptographic signatures. SSH repositories require Git on the remote host and the matching Islet helper, available through Set Up SSH Helper. The release includes AGPLv3 source archives and dependency notices.
