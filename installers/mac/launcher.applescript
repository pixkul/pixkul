-- PixKul launcher (macOS)
-- A thin wrapper with no logic of its own, entirely so the app users
-- double-click to START PixKul shows its own custom icon instead of a
-- generic shell-script icon. Hands off to run_server.command sitting
-- alongside it in the same folder, unchanged.
--
-- Compiled directly into PixKul_src/, so its own container IS
-- PixKul_src/ -- where run_server.command also lives.

-- Find this app's own folder without Finder: "container of" is a Finder
-- property and fails with error -1700 outside a tell-Finder block. The
-- trailing "/" makes the HFS path end in ":" as the code below expects.
set myPosixPath to POSIX path of (path to me)
set parentPosixPath to do shell script "dirname " & quoted form of myPosixPath
set containerPath to (POSIX file (parentPosixPath & "/")) as text
set posixContainer to POSIX path of containerPath
set commandPath to posixContainer & "run_server.command"

do shell script "open " & quoted form of commandPath
