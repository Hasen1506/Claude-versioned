<#
  Tally link. Runs on the Windows computer where Tally is open.
  It reads the closing stock and the sales from Tally, and sends them to your planning app. It never changes Tally.

  To set it up: right-click this file, choose "Run with PowerShell", and answer the questions.
  To stop it:   run it again and choose to remove it, and withdraw its key in the app (Connections, Keys).
#>
param([switch]$Run)
$ErrorActionPreference = 'Stop'
# what the app fills in when you download this file: its address, the company, and which place and customer here
$Filled = ''

$Name = 'Tally link'
if ($env:LOCALAPPDATA) { $Folder = Join-Path $env:LOCALAPPDATA 'TallyLink' } else { $Folder = Join-Path $HOME '.tally-link' }
$SettingsFile = Join-Path $Folder 'settings.json'
$LogFile = Join-Path $Folder 'log.txt'

Add-Type -AssemblyName System.Net.Http
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
$Utf8 = New-Object Text.UTF8Encoding($false)

function Add-LogLine([string]$Text) {
  Add-Content -Path $LogFile -Encoding UTF8 -Value ((Get-Date).ToString('yyyy-MM-dd HH:mm', [Globalization.CultureInfo]::InvariantCulture) + '  ' + $Text)
  if ((Get-Item $LogFile).Length -gt 1MB) { Set-Content -Path $LogFile -Encoding UTF8 -Value (Get-Content $LogFile -Tail 500) }
}

function ConvertTo-XmlText([string]$Text) { [Security.SecurityElement]::Escape($Text) }

# Tally says UTF-8, and sends some older letters all the same
function Read-Text([byte[]]$Bytes) {
  if ($Bytes.Length -gt 1 -and (($Bytes[0] -eq 0xFE -and $Bytes[1] -eq 0xFF) -or ($Bytes[0] -eq 0 -and $Bytes[1] -ne 0))) { return [Text.Encoding]::BigEndianUnicode.GetString($Bytes) }
  if ($Bytes.Length -gt 1 -and (($Bytes[0] -eq 0xFF -and $Bytes[1] -eq 0xFE) -or ($Bytes[1] -eq 0 -and $Bytes[0] -ne 0))) { return [Text.Encoding]::Unicode.GetString($Bytes) }
  try { return (New-Object Text.UTF8Encoding($false, $true)).GetString($Bytes) } catch { return [Text.Encoding]::GetEncoding(1252).GetString($Bytes) }
}

function Send-Web([string]$Url, [string]$Body, [string]$Type, [string]$Key) {
  $client = New-Object Net.Http.HttpClient
  try {
    $client.Timeout = [TimeSpan]::FromMinutes(3)
    $client.DefaultRequestHeaders.ExpectContinue = $false
    $content = New-Object Net.Http.StringContent($Body, $Utf8, $Type)
    $message = New-Object Net.Http.HttpRequestMessage([Net.Http.HttpMethod]::Post, $Url)
    $message.Content = $content
    if ($Key) { [void]$message.Headers.TryAddWithoutValidation('X-API-Key', $Key) }
    $answer = $client.SendAsync($message).GetAwaiter().GetResult()
    return @{ Status = [int]$answer.StatusCode; Text = (Read-Text $answer.Content.ReadAsByteArrayAsync().GetAwaiter().GetResult()) }
  } finally { $client.Dispose() }
}

# Every question to Tally is an export. None can write into Tally.
function Read-Tally($Settings, [string]$Type, [string]$Fetch, [string]$More, [string]$Dates) {
  $company = ''
  if ($Settings.tally_company) { $company = '<SVCURRENTCOMPANY>' + (ConvertTo-XmlText $Settings.tally_company) + '</SVCURRENTCOMPANY>' }
  $ask = '<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>PlannerList</ID></HEADER><BODY><DESC>' +
    '<STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>' + $company + $Dates + '</STATICVARIABLES>' +
    '<TDL><TDLMESSAGE><COLLECTION NAME="PlannerList" ISMODIFY="No"><TYPE>' + $Type + '</TYPE><FETCH>' + $Fetch + '</FETCH>' + $More + '</TDLMESSAGE></TDL></DESC></BODY></ENVELOPE>'
  try { $answer = Send-Web $Settings.tally $ask 'text/xml' '' }
  catch { throw "Tally does not answer at $($Settings.tally). Open Tally with your company, and in Tally press F1, Settings, Connectivity: 'TallyPrime acts as' must be Server or Both, port 9000." }
  if ($answer.Status -ne 200) { throw "Tally answered with error $($answer.Status)." }
  return $answer.Text
}

function Get-Day([int]$Back, [string]$Format) { (Get-Date).AddDays(-$Back).ToString($Format, [Globalization.CultureInfo]::InvariantCulture) }

function Get-MessageId([string]$Place, [string]$Others, [string]$From, [string]$To, [string]$Stock, [string]$Sales) {
  $sha = [Security.Cryptography.SHA256]::Create()
  try {
    $bytes = $sha.ComputeHash($Utf8.GetBytes("$Place`n$Others`n$From`n$To`n$Stock`n$Sales"))
    return 'tally-' + ([BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant().Substring(0, 24))
  } finally { $sha.Dispose() }
}

function Read-TallyData($Settings) {
  $until = '<SVTODATE TYPE="Date">' + (Get-Day 0 'yyyyMMdd') + '</SVTODATE>'
  $stock = Read-Tally $Settings 'StockItem' 'Name, BaseUnits, ClosingBalance' '</COLLECTION>' $until
  $sales = ''
  if ($Settings.sales_days -gt 0) {
    $sales = Read-Tally $Settings 'Voucher' 'Date, VoucherNumber, VoucherTypeName, PartyLedgerName, IsCancelled, IsOptional, AllInventoryEntries.*' `
      '<FILTER>PlannerIsSale</FILTER></COLLECTION><SYSTEM TYPE="Formulae" NAME="PlannerIsSale">$$IsSales:$VoucherTypeName</SYSTEM>' `
      ('<SVFROMDATE TYPE="Date">' + (Get-Day $Settings.sales_days 'yyyyMMdd') + '</SVFROMDATE>' + $until)
  }
  $from = Get-Day $Settings.sales_days 'yyyy-MM-dd'
  $to = Get-Day 0 'yyyy-MM-dd'
  return @{ from = $from; to = $to; stock = $stock; sales = $sales; message_id = (Get-MessageId ([string]$Settings.place) ([string]$Settings.others) $from $to $stock $sales) }
}

function Send-TallyPayload($Settings, [string]$Key, $Data, [bool]$DryRun) {
  $body = @{ message_id = $Data.message_id; dry_run = $DryRun; place = $Settings.place; others = $Settings.others
    from = $Data.from; to = $Data.to; stock = $Data.stock; sales = $Data.sales } | ConvertTo-Json -Compress
  $answer = Send-Web $Settings.address $body 'application/json' $Key
  try { $said = $answer.Text | ConvertFrom-Json } catch { throw "The app at $($Settings.address) did not answer as expected (code $($answer.Status)). Is it open and published?" }
  if ($answer.Status -ne 200) { throw "The app did not take it: $($said.detail)" }
  return $said.message
}

# ---- every hour, by itself ------------------------------------------------------------------------------------------
if ($Run) {
  try {
    $settings = Get-Content $SettingsFile -Raw -Encoding UTF8 | ConvertFrom-Json
    $secret = New-Object Net.NetworkCredential('', (ConvertTo-SecureString $settings.key))
    $data = Read-TallyData $settings
    $result = Send-TallyPayload $settings $secret.Password $data $false
    Add-LogLine $result.summary
    exit 0
  } catch { Add-LogLine ('Not sent: ' + $_.Exception.Message); exit 1 }
}

# ---- set-up, by a person --------------------------------------------------------------------------------------------
function Ask([string]$Question, [string]$Default) {
  if ($Default) { $said = Read-Host "$Question [$Default]" } else { $said = Read-Host $Question }
  if ($said.Trim()) { return $said.Trim() } else { return $Default }
}
function Test-Yes([string]$Question) { return (Read-Host "$Question (y/n)").Trim() -match '^[yY]' }
function Remove-Link {
  if (Get-Command Unregister-ScheduledTask -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName $Name -Confirm:$false -ErrorAction SilentlyContinue }
  Remove-Item $SettingsFile -ErrorAction SilentlyContinue
}

try {
  New-Item -ItemType Directory -Force -Path $Folder | Out-Null
  Write-Host ''
  Write-Host 'Tally link: reads stock and sales from Tally and sends them to your planning app.' -ForegroundColor Cyan
  Write-Host 'It only reads Tally. Nothing is saved in the app before you have seen it and said yes.'
  Write-Host ''
  if ((Test-Path $SettingsFile) -and (Test-Yes 'It is set up on this computer already. Remove it?')) { Remove-Link; Write-Host 'Removed. Withdraw its key in the app too.'; return }

  $preset = New-Object PSObject
  if ($Filled) { $preset = $Utf8.GetString([Convert]::FromBase64String($Filled)) | ConvertFrom-Json }
  $address = [string]$preset.address; $place = [string]$preset.place; $others = [string]$preset.others
  if (-not $address) {
    $address = Ask "The app's address for Tally, from its Connections page" ''
    $place = Ask "The code of the place in the app where this stock lies" ''
    $others = Ask "The code of the customer that sales count for whose customer is not in the app (empty: leave them out)" ''
  }
  if ($address -notmatch '^https://' -and $address -notmatch '^http://(localhost|127\.0\.0\.1)[:/]') { throw "The app's address must start with https." }
  $settings = [PSCustomObject]@{ address = $address; place = $place; others = $others; tally = 'http://localhost:9000'; tally_company = ''; sales_days = 35; key = '' }

  $settings.tally = Ask "Tally's address" $settings.tally
  $companyXml = Read-Tally $settings 'Company' 'Name' '</COLLECTION>' ''
  $open = @(
    [regex]::Matches($companyXml, '<COMPANY\b(?:[^>]*?\bNAME="([^"]*)"|[^>]*>(?:(?!</COMPANY>)[\s\S])*?<NAME(?:\s[^>]*)?>([^<]*)</NAME>)') |
      ForEach-Object { [Net.WebUtility]::HtmlDecode($(if ($_.Groups[1].Success) { $_.Groups[1].Value } else { $_.Groups[2].Value })).Trim() } |
      Where-Object { $_ } | Select-Object -Unique
  )
  if (-not $open.Count) { throw 'Tally answers, but no company is open in it. Open your company and run this again.' }
  $settings.tally_company = $open[0]
  if ($open.Count -gt 1) {
    for ($i = 0; $i -lt $open.Count; $i++) { Write-Host "  $($i + 1). $($open[$i])" }
    $pick = 0
    while ($pick -lt 1 -or $pick -gt $open.Count) { $pick = (Ask 'Which company? Its number' '1') -as [int] }
    $settings.tally_company = $open[$pick - 1]
  }
  Write-Host "Company in Tally: $($settings.tally_company)"
  $secure = Read-Host 'Paste the key made in the app (Connections, Tally) and press Enter' -AsSecureString
  $key = (New-Object Net.NetworkCredential('', $secure)).Password.Trim()
  if (-not $key) { throw 'No key was pasted. Make a key in the app (Connections, Tally) and try again.' }

  Write-Host ''
  Write-Host 'Trying it. Nothing is saved yet...'
  $data = Read-TallyData $settings
  $result = Send-TallyPayload $settings $key $data $true
  Write-Host $result.summary -ForegroundColor Cyan
  foreach ($row in @($result.items | Where-Object { $_.status -eq 'refused' }) + @($result.items | Where-Object { $_.status -ne 'refused' } | Select-Object -First 30)) { Write-Host "  $($row.ref): $($row.message)" }
  Write-Host ''
  Write-Host 'Compare a few numbers with Tally before you say yes.'
  if (-not (Test-Yes 'Save this in the app?')) {
    Set-Content -Path (Join-Path $Folder 'last-stock.xml') -Value $data.stock -Encoding UTF8
    if ($data.sales) { Set-Content -Path (Join-Path $Folder 'last-sales.xml') -Value $data.sales -Encoding UTF8 }
    Write-Host "Nothing was saved. What Tally answered is in $Folder."
    return
  }
  $result = Send-TallyPayload $settings $key $data $false
  Write-Host $result.summary -ForegroundColor Green
  Add-LogLine $result.summary

  if (-not (Get-Command Register-ScheduledTask -ErrorAction SilentlyContinue)) { Write-Host 'This computer has no Task Scheduler, so it will not repeat by itself.'; return }
  if (Test-Yes 'Do this by itself every hour, while you are signed in to this computer and Tally is open?') {
    $settings.key = ConvertFrom-SecureString (ConvertTo-SecureString $key -AsPlainText -Force)   # only this Windows user on this computer can read it
    Set-Content -Path $SettingsFile -Encoding UTF8 -Value ($settings | ConvertTo-Json)
    $copy = Join-Path $Folder 'tally-link.ps1'
    if ($PSCommandPath -ne $copy) { Copy-Item $PSCommandPath $copy -Force }
    $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$copy`" -Run"
    $when = New-ScheduledTaskTrigger -Once -At (Get-Date).AddHours(1) -RepetitionInterval (New-TimeSpan -Hours 1) -RepetitionDuration (New-TimeSpan -Days 3650)
    $how = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 15)
    Register-ScheduledTask -TaskName $Name -Action $action -Trigger $when -Settings $how -Force | Out-Null
    Write-Host "Done. It sends every hour, and writes what happened in $LogFile."
  }
} catch { Write-Host ''; Write-Host $_.Exception.Message -ForegroundColor Red } finally { Write-Host ''; [void](Read-Host 'Press Enter to close') }
