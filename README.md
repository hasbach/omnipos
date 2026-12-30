<div align="center">
<img width="1200" height="475" alt="GHBanner" src="https://github.com/user-attachments/assets/0aa67016-6eaf-458a-adb2-6e31a0763ed6" />
</div>

# OmniPOS Terminal

## Windows development

Install Git and Node.js 22 x64 (22.12 or later in the 22.x series).
From a new PowerShell window in your projects directory run

```powershell
git clone --branch 004-business-relationships https://github.com/hasbach/omnipos.git
Set-Location omnipos
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\scripts\setup-windows.ps1
npm.cmd run electron:dev
```

Setup replaces node_modules from the lockfile, rebuilds SQLite for Electron and builds the desktop, server and monitor. Use -CheckOnly for a prerequisite check. If native modules need compilation, install Python and Visual Studio Build Tools with Desktop development with C++. Close the app before rebuilding. Use npm.cmd test for the regression suite.

On an existing checkout, check `git status` and save local work first. Use `git fetch origin` then `git switch 004-business-relationships` and `git pull --ff-only`. Repeat setup when dependencies change. Keep machine-specific settings separate. See [.env.example](.env.example) for configuration names. Keep private service credentials on trusted servers. Never commit customer databases, sessions, keys or tokens.

## Signed Windows releases

Use a dedicated signing PC with a Windows code signing certificate and accessible private key. The development machines can build and test without that certificate. A GitHub publishing token only authorizes uploads.

```powershell
Get-ChildItem Cert:\CurrentUser\My,Cert:\LocalMachine\My -CodeSigningCert | Select-Object Subject,NotAfter,HasPrivateKey,Thumbprint
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\scripts\build-signed.ps1 -Thumbprint <replace-with-thumbprint> -CheckOnly
```

Replace the placeholder including angle brackets. The check looks for the selected certificate, date range and private key. After updating the version and testing the release commit, omit -CheckOnly to build. Verify the script reports success for the installer, portable executable and unpacked app. It checks Windows trust and the signer thumbprint. Never distribute a failed build.

Publishing is separate, and it can trigger automatic updates for installed customers. Installed apps look for new versions in the public [omnipos-releases](https://github.com/hasbach/omnipos-releases/releases) repository, which holds only installers and never code. Create a release there with the matching version tag (such as `v1.19.0`) and upload the verified installer, blockmap, portable executable and latest.yml from the same output directory.

- **1.18.0 goes in both repositories.** Versions up to 1.17.0 look for updates in the code repository, so publish 1.18.0 there too, with the same four files.
- **Later versions go in omnipos-releases only.**
- **Keep the code repository public until every register is on 1.18.0.** A register that is still older then stops finding updates and needs the installer by hand.
- **Signing:** once a signed version is installed, it only accepts updates signed by the same publisher. The releases up to 1.17.0 were not signed.

## License Activation

New registrations are inactive until approved. To activate your license (or renew a
subscription), contact:

- **Email:** hsalloum60@gmail.com
- **Phone:** +961 71 315 744
