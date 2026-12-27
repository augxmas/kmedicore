param([string]$Key = 'C:\proj\minwon-poc-20261013.pem', [switch]$HomeOnly, [switch]$ModsOnly)
$ErrorActionPreference = 'Stop'
$server = 'ubuntu@133.186.218.233'
$options = @('-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-i', $Key)
function Publish-StaticFile([string]$Source, [string]$Destination) {
    $hash = (Get-FileHash -Algorithm SHA256 $Source).Hash.ToLowerInvariant()
    $staged = "kmedicore-deploy/$hash"
    scp.exe @options $Source "${server}:$staged"
    if ($LASTEXITCODE) { throw "Upload failed for $Source" }
    $target = "/var/www/kmedicore/$Destination"
    ssh.exe @options $server "echo '$hash  $staged' | sha256sum -c - && install -m 644 $staged $target.new && mv $target.new $target"
    if ($LASTEXITCODE) { throw "Publish failed for $Source" }
}
Push-Location "$PSScriptRoot\.."
try {
    if (-not $ModsOnly) {
        node homepage/build.cjs
        if ($LASTEXITCODE) { throw 'Build failed' }
    }
    if (-not $HomeOnly) {
        Publish-StaticFile public/assets/home/mods-seoul-beauty-hero.png mods/assets/home/mods-seoul-beauty-hero.png
        Publish-StaticFile public/favicon.svg mods/favicon.svg
        Publish-StaticFile public/mods/popups.js mods/popups.js
        Publish-StaticFile public/mods/index.html mods/index.html
    }
    if ($ModsOnly) { return }
    Publish-StaticFile homepage/site/global-care.jpg site/global-care.jpg
    Publish-StaticFile homepage/site/patient-journey.jpg site/patient-journey.jpg
    Publish-StaticFile homepage/site/guide-art.jpg site/guide-art.jpg
    Publish-StaticFile homepage/site/index.html site/index.html
    Copy-Item homepage/site/index.html public/index.html
} finally {
    Pop-Location
}
