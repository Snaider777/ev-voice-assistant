Add-Type -AssemblyName System.Speech;
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer;
$synth.GetInstalledVoices() | Select-Object -Property @{Name="Name";Expression={$_.VoiceInfo.Name}}, @{Name="Culture";Expression={$_.VoiceInfo.Culture}}, @{Name="Gender";Expression={$_.VoiceInfo.Gender}}
