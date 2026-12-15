-- PixKul uninstaller (macOS)
-- Compiled directly into PixKul_src/, so its own container IS
-- PixKul_src/ -- the folder this uninstaller ultimately removes.
--
-- Asks a separate, explicit question about deleting photo/video data,
-- defaulting to KEEPING it -- same behavior as the Windows uninstaller.
-- If kept, the data folder is moved to the Desktop first (as
-- "PixKul_data_backup") so it survives PixKul_src being removed, and a
-- future install can be pointed at it to pick up where this one left off.

-- Find this app's own folder without Finder: "container of" is a Finder
-- property and fails with error -1700 outside a tell-Finder block. The
-- trailing "/" makes the HFS path end in ":" as the code below expects.
set myPosixPath to POSIX path of (path to me)
set parentPosixPath to do shell script "dirname " & quoted form of myPosixPath
set containerPath to (POSIX file (parentPosixPath & "/")) as text
set posixContainer to POSIX path of containerPath

-- Only the separate "Cancel" button stops the uninstall (AppleScript raises
-- error -128 for the cancel button); nothing has been changed at that point.
set dataChoice to button returned of (display dialog ¬
	"PixKul is about to be removed." & return & return & ¬
	"Do you also want to permanently delete your photo/video library (everything in the data folder)?" & return & return & ¬
	"Choose \"Keep My Data\" to preserve it -- it will be moved to your Desktop first, as \"PixKul_data_backup\"." ¬
	buttons {"Cancel", "Delete Everything", "Keep My Data"} ¬
	default button "Keep My Data" ¬
	cancel button "Cancel" ¬
	with icon caution ¬
	with title "Uninstall PixKul")

if dataChoice is "Keep My Data" then
	set dataPosixPath to posixContainer & "data"
	set desktopPosixPath to POSIX path of (path to desktop folder)
	set backupPosixPath to desktopPosixPath & "PixKul_data_backup"
	-- Never overwrite or nest into an earlier backup: if one exists, stop
	-- before anything is moved or removed.
	set backupExists to false
	try
		do shell script "test -e " & quoted form of backupPosixPath
		set backupExists to true
	end try
	if backupExists then
		display dialog "A folder named PixKul_data_backup is already on your Desktop." & return & return & ¬
			"Uninstall has been stopped so that backup is not overwritten. Rename or move it, then run Uninstall PixKul again. Nothing has been changed." ¬
			buttons {"OK"} default button "OK" with icon stop
		error number -128
	end if
	try
		do shell script "if [ -d " & quoted form of dataPosixPath & " ]; then " & ¬
			"mv " & quoted form of dataPosixPath & " " & quoted form of backupPosixPath & "; fi"
	on error errMsg
		display dialog "Could not move your data to the Desktop automatically:" & return & errMsg & ¬
			return & return & "Uninstall has been stopped so nothing is lost. Your data is still in place at:" & return & dataPosixPath ¬
			buttons {"OK"} default button "OK" with icon stop
		error number -128 -- user-cancels the whole uninstall
	end try
end if

display dialog "PixKul will now be removed." & return & return & "This window will close on its own." ¬
	buttons {"OK"} default button "OK" giving up after 2

-- Removing the folder this uninstaller itself lives inside is the
-- standard pattern for a self-contained macOS uninstaller. Moving it to the
-- Trash (not rm -rf) keeps it recoverable. mv is used rather than Finder,
-- because Apple events to Finder need Automation permission (error -1743).
-- A timestamp keeps the name unique so an earlier PixKul already in the Trash
-- is never overwritten. parentPosixPath has no trailing "/", so mv moves the
-- folder itself.
set trashPosixPath to POSIX path of (path to trash folder)
set stamp to do shell script "date +%Y-%m-%d_%H%M%S"
try
	do shell script "mv " & quoted form of parentPosixPath & " " & quoted form of (trashPosixPath & "PixKul " & stamp)
on error errMsg
	display dialog "Could not move PixKul to the Trash:" & return & errMsg & return & return & ¬
		"You can drag this folder to the Trash yourself:" & return & parentPosixPath ¬
		buttons {"OK"} default button "OK" with icon stop
end try
