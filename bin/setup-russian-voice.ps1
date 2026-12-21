$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
Set-Location $projectRoot
python -m venv .venv-asr
if ($LASTEXITCODE -ne 0) { throw 'Не удалось создать Python-окружение.' }
$pythonExe = Join-Path $projectRoot '.venv-asr\Scripts\python.exe'
& $pythonExe -m pip install 'faster-whisper==1.2.1'
if ($LASTEXITCODE -ne 0) { throw 'Не удалось установить faster-whisper.' }
& $pythonExe -c "from faster_whisper import WhisperModel; WhisperModel('small', device='cpu', compute_type='int8', cpu_threads=6); print('Модель готова')"
if ($LASTEXITCODE -ne 0) { throw 'Не удалось загрузить модель.' }
