Set-Location -LiteralPath $PSScriptRoot
$env:PYTHONIOENCODING = 'utf-8'
python -m campus_c.server --demo --judge local --port 8000
