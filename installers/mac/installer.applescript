-- PixKul Installer (macOS)
-- The distributed installer carries PixKul_src inside its own bundle
-- (Contents/Resources/PixKul_src, BUILD_INSTRUCTIONS step 6), so the zip holds
-- one item and nothing can be separated. A PixKul_src folder next to the .app
-- is still accepted, for running a build straight from the source folder.

property pixkulVersion : "1.04"

-- ---------- Locate PixKul_src sitting next to this installer ----------
-- Find this app's own folder without Finder: "container of" is a Finder
-- property and fails with error -1700 outside a tell-Finder block. The
-- trailing "/" makes the HFS path end in ":" as the code below expects.
set myPosixPath to POSIX path of (path to me)
set parentPosixPath to do shell script "dirname " & quoted form of myPosixPath
set installerContainer to (POSIX file (parentPosixPath & "/")) as text

-- Look inside the bundle first. A browser-downloaded app opened with
-- Open Anyway runs from a read-only App Translocation copy that holds only the
-- .app bundle, so a sibling folder is invisible there; the bundle's own
-- Resources folder travels with it. myPosixPath of a bundle ends in "/".
set bundleSourcePosix to myPosixPath & "Contents/Resources/PixKul_src/"
set sourceExists to false
try
	do shell script "test -d " & quoted form of bundleSourcePosix
	set sourceFolderPath to (POSIX file bundleSourcePosix) as text
	set sourceExists to true
end try

-- Fallback: PixKul_src next to the installer (running a build from the source folder).
if not sourceExists then
	set sourceFolderPath to installerContainer & "PixKul_src:"
	try
		sourceFolderPath as alias
		set sourceExists to true
	end try
end if

if not sourceExists then
	display dialog "Could not find the PixKul_src folder." & return & return & ¬
		"The PixKul files inside PixKul Installer.app are missing -- the download " & ¬
		"may be incomplete. Download PixKulInstaller-Mac.zip again from pixkul.com " & ¬
		"and unzip it." ¬
		buttons {"OK"} default button "OK" with icon stop
	error number -128
end if

-- ---------- Welcome ----------
display dialog "Welcome to PixKul " & pixkulVersion & return & return & ¬
	"A fully local, privacy-first photo and video manager. This installer " & ¬
	"will set everything up on this machine -- no cloud, no account, nothing " & ¬
	"leaves your computer." ¬
	buttons {"Cancel", "Continue"} default button "Continue" with icon note ¬
	with title "PixKul Installer"

-- ---------- License agreement ----------
-- AGPL-3.0 acceptance, matching the Windows installer's LicenseFile page.
-- A dialog is not a scrollable text view, so the full text opens in TextEdit
-- (open -e goes through LaunchServices: no Apple events, no Automation prompt).
-- The notice does not paraphrase the license terms. This step comes before the
-- folder choice, so Decline leaves nothing behind.
set licensePosixPath to (POSIX path of sourceFolderPath) & "LICENSE"
set licenseExists to false
try
	do shell script "test -f " & quoted form of licensePosixPath
	set licenseExists to true
end try
if not licenseExists then
	display dialog "The license file (PixKul_src/LICENSE) is missing, so PixKul cannot be installed." & return & return & ¬
		"Download PixKulInstaller-Mac.zip again from pixkul.com and unzip it." ¬
		buttons {"OK"} default button "OK" with icon stop with title "PixKul Installer"
	error number -128
end if

set licenseAccepted to false
repeat until licenseAccepted
	try
		set licenseChoice to button returned of (display dialog "PixKul is free software, licensed under the GNU Affero General Public License, version 3 (AGPL-3.0). " & ¬
			"It comes with NO WARRANTY, to the extent permitted by law." & return & return & ¬
			"Please read the full license before installing. Click Agree to accept its terms." ¬
			buttons {"Decline", "Read License", "Agree"} default button "Read License" cancel button "Decline" ¬
			with icon note with title "License Agreement")
	on error number -128
		display dialog "PixKul was not installed." buttons {"OK"} default button "OK" with icon note with title "PixKul Installer"
		error number -128
	end try
	if licenseChoice is "Agree" then
		set licenseAccepted to true
	else
		do shell script "open -e " & quoted form of licensePosixPath
	end if
end repeat

-- ---------- Choose install location ----------
set defaultInstallParent to (path to applications folder) as text
set chosenParent to choose folder with prompt "Choose where to install PixKul:" default location (alias defaultInstallParent)
set installFolderPath to (chosenParent as text) & "PixKul:"
set installPosixPath to POSIX path of installFolderPath

-- ---------- Reinstall reassurance ----------
-- If the chosen folder already holds a PixKul library, say plainly that
-- installing here never touches it. `test -s` (exists AND non-empty) is used
-- because a fresh install ships a zero-byte placeholder repository.db, which
-- must not count as an existing library. The statement is true because the
-- copy step below only ever ADDS to data/.
set hasExistingData to false
try
	do shell script "test -s " & quoted form of (installPosixPath & "data/db/repository.db")
	set hasExistingData to true
end try
if hasExistingData then
	display dialog "An existing PixKul library was found in this folder." & return & return & ¬
		"Installing here updates PixKul itself, but your photos, videos and database are never modified, moved or deleted." ¬
		buttons {"Continue"} default button "Continue" with icon note with title "PixKul Installer"
end if

-- ---------- Choose port ----------
set portAnswer to display dialog "Which port should PixKul run on?" & return & return & ¬
	"PixKul will be reachable at http://localhost:<port>. The default works " & ¬
	"for almost everyone -- only change this if something else on this Mac " & ¬
	"already uses port 8000." ¬
	default answer "8000" buttons {"Continue"} default button "Continue" with icon note

set chosenPort to text returned of portAnswer
try
	chosenPort as integer
on error
	display dialog "That doesn't look like a valid port number -- using the default, 8000, instead." ¬
		buttons {"OK"} default button "OK" with icon caution
	set chosenPort to "8000"
end try

-- ---------- Copy PixKul_src to the install location ----------
-- Application files are always refreshed. The data/ folder is only ever ADDED
-- to: its skeleton is created when missing and nothing already inside it is
-- overwritten (`cp -n`; `|| true` because BSD cp exits non-zero when it skips
-- an existing file, which would abort the install). PixKul_src ships a
-- zero-byte placeholder data/db/repository.db, and a plain `cp -R` over an
-- existing library would replace the user's real database with it.
set sourcePosixPath to POSIX path of sourceFolderPath
display dialog "Copying PixKul into place..." buttons {} giving up after 1
try
	do shell script "mkdir -p " & quoted form of installPosixPath
	-- cp -R keeps the download mark (com.apple.quarantine) of a browser-downloaded
	-- installer; each copied application item loses it, so the installed PixKul.app and
	-- Uninstall PixKul.app are not blocked or translocated again. data/ is not touched.
	-- An existing .app bundle is removed before it is copied, so its executable is a new
	-- file: macOS can refuse to start an app whose executable was overwritten in place
	-- (POSIX 162). Only .app bundles; data/ is still only ever added to.
	do shell script "cd " & quoted form of sourcePosixPath & " && for item in * .[!.]*; do " & ¬
		"[ -e \"$item\" ] || continue; " & ¬
		"[ \"$item\" = \"data\" ] && continue; " & ¬
		"case \"$item\" in *.app) rm -rf " & quoted form of installPosixPath & "\"$item\";; esac; " & ¬
		"cp -R \"$item\" " & quoted form of installPosixPath & "; " & ¬
		"xattr -dr com.apple.quarantine " & quoted form of installPosixPath & "\"$item\" 2>/dev/null || true; " & ¬
		"done; cp -Rn data " & quoted form of installPosixPath & " 2>/dev/null || true"
on error errMsg
	display dialog "Could not copy PixKul to the chosen location:" & return & errMsg buttons {"OK"} default button "OK" with icon stop
	error number -128
end try

-- A reinstall overwrites applet.icns inside existing bundles, and Finder keeps
-- the cached icon until the bundle's modification date changes. Best effort
-- only: an icon refresh must never fail the install.
try
	do shell script "touch " & quoted form of (installPosixPath & "PixKul.app") & " " & quoted form of (installPosixPath & "Uninstall PixKul.app")
end try

-- ---------- Homebrew: install if missing, handling both Intel and Apple Silicon ----------
-- Apple Silicon Homebrew installs to /opt/homebrew; Intel Homebrew
-- installs to /usr/local. Both paths are checked explicitly rather
-- than assuming one, since which applies depends on the Mac this
-- installer actually runs on, not on which Mac built it.
set brewPath to ""
try
	set brewPath to do shell script "command -v brew"
on error
	try
		set brewPath to do shell script "test -x /opt/homebrew/bin/brew && echo /opt/homebrew/bin/brew"
	on error
		try
			set brewPath to do shell script "test -x /usr/local/bin/brew && echo /usr/local/bin/brew"
		end try
	end try
end try

if brewPath is "" then
	display dialog "Homebrew (needed to install Python, Node.js, ExifTool, and FFmpeg) " & ¬
		"was not found and will now be installed. This step needs your Mac password " & ¬
		"and can take several minutes." buttons {"Continue"} default button "Continue" with icon note
	try
		do shell script "/bin/bash -c \"$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)\"" with administrator privileges
		try
			set brewPath to do shell script "test -x /opt/homebrew/bin/brew && echo /opt/homebrew/bin/brew"
		on error
			set brewPath to do shell script "test -x /usr/local/bin/brew && echo /usr/local/bin/brew"
		end try
	on error errMsg
		display dialog "Homebrew installation failed:" & return & errMsg & return & return & ¬
			"You can install it manually from https://brew.sh, then re-run this installer." ¬
			buttons {"OK"} default button "OK" with icon stop
		error number -128
	end try
end if

set brewDir to do shell script "dirname " & quoted form of brewPath

-- ---------- Dependencies via brew, only installing what's missing ----------
on ensureBrewPackage(packageName, checkCommand, brewDir)
	try
		-- do shell script does not load the user's shell profile, so brewDir is added to
		-- PATH here; otherwise an installed Homebrew tool is never found.
		do shell script "PATH=" & quoted form of brewDir & ":$PATH; command -v " & checkCommand
	on error
		display dialog "Installing " & packageName & " (this can take a few minutes)..." buttons {} giving up after 1
		try
			do shell script quoted form of (brewDir & "/brew") & " install " & packageName
		on error errMsg
			display dialog "Could not install " & packageName & " automatically:" & return & errMsg & ¬
				return & return & "Install it manually (brew install " & packageName & "), then re-run this installer." ¬
				buttons {"OK"} default button "OK" with icon stop
			error number -128
		end try
	end try
end ensureBrewPackage

ensureBrewPackage("python@3.11", "python3.11", brewDir)
ensureBrewPackage("node", "node", brewDir)
ensureBrewPackage("exiftool", "exiftool", brewDir)
ensureBrewPackage("ffmpeg", "ffmpeg", brewDir)

-- ---------- venv, Python dependencies, frontend build ----------
display dialog "Setting up PixKul (this is the slowest part -- several minutes)..." buttons {} giving up after 1

-- Every setup command runs with brewDir first on PATH: do shell script starts with
-- PATH=/usr/bin:/bin:/usr/sbin:/sbin, which holds neither python3.11 nor the node
-- that npm ("#!/usr/bin/env node") needs.
set brewPathEnv to "export PATH=" & quoted form of brewDir & ":$PATH; "
try
	do shell script brewPathEnv & "cd " & quoted form of installPosixPath & " && " & quoted form of (brewDir & "/python3.11") & " -m venv venv"
	do shell script brewPathEnv & "cd " & quoted form of installPosixPath & " && ./venv/bin/python -m pip install --upgrade pip -r requirements.txt"
	do shell script brewPathEnv & "cd " & quoted form of (installPosixPath & "frontend") & " && " & brewDir & "/npm install"
	do shell script brewPathEnv & "cd " & quoted form of (installPosixPath & "frontend") & " && " & brewDir & "/npm install react-window@1.8.10 --legacy-peer-deps"
	do shell script brewPathEnv & "cd " & quoted form of (installPosixPath & "frontend") & " && " & brewDir & "/npm run build"
on error errMsg
	display dialog "Something went wrong during setup:" & return & errMsg & return & return & ¬
		"See the Developer Guide's Part 1 (Running from source) to finish this step manually." ¬
		buttons {"OK"} default button "OK" with icon stop
	error number -128
end try

-- ---------- Data folder skeleton ----------
do shell script "mkdir -p " & quoted form of (installPosixPath & "data/input") & ¬
	" " & quoted form of (installPosixPath & "data/db") & ¬
	" " & quoted form of (installPosixPath & "data/repository")

-- ---------- Generate run_server.command ----------
-- IMPORTANT: line joins below use (ASCII character 10), never AppleScript's
-- `return` keyword. `return` is a carriage return (CR), a holdover from
-- classic Mac OS's line-ending convention -- using it here corrupts the
-- #!/bin/bash shebang line and produces a script that fails with a
-- "bad interpreter" error. The character code is the only safe choice
-- for content a shell needs to parse.
set nl to ASCII character 10
set scriptLines to "#!/bin/bash" & nl & ¬
	"cd " & quoted form of installPosixPath & nl & ¬
	"source venv/bin/activate" & nl & ¬
	"export PIXKUL_PORT=" & chosenPort & nl & ¬
	"(sleep 4 && open \"http://localhost:" & chosenPort & "\") &" & nl & ¬
	"python manage.py serve" & nl

set scriptPath to installPosixPath & "run_server.command"
do shell script "cat > " & quoted form of scriptPath & " << 'PIXKUL_EOF'" & nl & scriptLines & "PIXKUL_EOF"
do shell script "chmod +x " & quoted form of scriptPath

-- ---------- Stamp real version metadata (osacompile alone leaves none) ----------
try
	do shell script "/usr/libexec/PlistBuddy -c \"Add :CFBundleShortVersionString string " & pixkulVersion & "\" " & ¬
		quoted form of (installPosixPath & "PixKul.app/Contents/Info.plist")
end try
try
	do shell script "/usr/libexec/PlistBuddy -c \"Add :CFBundleShortVersionString string " & pixkulVersion & "\" " & ¬
		quoted form of (installPosixPath & "Uninstall PixKul.app/Contents/Info.plist")
end try

-- ---------- Finish ----------
set openNow to button returned of (display dialog "PixKul is installed." & return & return & ¬
	"Use \"PixKul\" inside the install folder to start it any time -- that's the " & ¬
	"one with PixKul's own icon. \"Uninstall PixKul\" is right alongside it." ¬
	buttons {"Done", "Open Install Folder"} default button "Open Install Folder" with icon note ¬
	with title "PixKul Installer")

if openNow is "Open Install Folder" then
	tell application "Finder"
		activate
		open (installFolderPath as alias)
	end tell
end if
