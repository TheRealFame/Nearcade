<p align="left">
  <img src="assets/NearcadeTitle.png" width="400">
<h1>Nearcade <a href="https://discord.gg/Yz3NeEBdPQ" target="_blank" title="Join our Discord"><img src="https://img.icons8.com/?size=100&id=M725CLW4L7wE&format=png&color=000000" width="28" height="28" style="vertical-align:middle;"></a></h1>

<a href="https://alternativeto.net/software/nearcade/about/?utm_source=badge&utm_medium=referral" target="_blank">
  <img src="https://alternativeto.net/static/badges/badge-compact-dark.svg"
       alt="Nearcade | AlternativeTo"
       width="171" height="58"
       style="width: 171px; height: 58px;" />
</a>

[Englisch](README.md)\|[Spanisch](README.es.md)\|[Französisch](README.fr.md)\|[Deutsch](README.de.md)\|[Portugiesisch](README.pt.md)\|[japanisch](README.ja.md)

## Screenshots – Dashboard, Viewer-Seite, Arcade

<div align="center">
  <img src="assets/screenshots/nearcade-client-home.png" alt="Nearcade Host" width="45%">
  <img src="assets/screenshots/nearcade-host.png" alt="Nearcade Host" width="45%">
  <img src="assets/screenshots/nearcade-viewer.png" alt="Nearcade Viewer" width="45%">
  <img src="assets/screenshots/nearcade-arcade.png" alt="Nearcade Arcade" width="45%">
</div>

## Projektmission

Nearcade ist eine Open-Source-Plattform, die es Ihnen ermöglicht, lokale Koop-Spiele über das Internet mit Freunden zu spielen – als kostenlose, selbst gehostete Plattform**Parsec & Parsec Arcade-Alternative**. Es nutzt Peer-to-Peer-WebRTC-Verbindungen und natives Audio- und Eingangsrouting des Betriebssystems, um die Eingangsverzögerung gering zu halten.

Der Schwerpunkt liegt auf privaten Setups und Community-Lobbys ([Durchsuchen Sie Nearcade Arcade](https://nearcade.cutefame.net/arcade)). Die Host-App erfordert keine spezielle Netzwerkkonfiguration. Zuschauer nehmen über einen Standard-Webbrowser auf Desktop- oder Mobilgeräten teil. Die Benutzeroberfläche des mobilen Viewers umfasst Touch-Bedienelemente und einen virtuellen Joystick. Benutzer müssen zum Spielen nichts herunterladen.

## Systemanforderungen

Um die Host-Anwendung auszuführen, muss auf Ihrem Computer eine spezielle Software installiert sein.

### Erforderliche Software

-   Node.js Version 18 oder neuer.
-   Python 3 für die Controller-Virtualisierungsbrücke.
-   Git zum Herunterladen des Quellcodes.

### Linux-Anforderungen

-   PipeWire muss Ihr aktiver Audioserver sein. Die App zielt direkt auf PipeWire-Knoten ab, um Spielaudio von Sprachchats zu trennen. Es funktioniert nicht mit PulseAudio.
-   In Ihrem Kernel muss das Uinput-Modul aktiviert sein, damit die App native virtuelle Gamepads erstellen kann.
-   Das System stellt native udev-Regeln bereit, um Maus- und Tastaturverwechslungsflaggen zu blockieren. Dadurch werden die normalen Steam-Eingabebeschränkungen umgangen. Das bereitgestellte Setup-Skript übernimmt diesen Schritt.

### Windows-Anforderungen

-   Sie müssen den ViGEmBus-Treiber manuell installieren, um die Gamepad-Unterstützung unter Windows zu aktivieren.

### Gebündelte Abhängigkeiten

Die App bündelt Cloudflared- und Zrok-Binärdateien für das Tunneln und führt sie nativ aus. Sie müssen diese nicht manuell installieren. Das Netzwerkrouting basiert auf einem externen Rust VPS-Router für die Signalisierung, während das Medienstreaming hauptsächlich über WebCodecs-Pipelines oder WebRTC mit extrem niedriger Latenz erfolgt.

## Plattformunterstützungsmatrix

| Besonderheit                             | Linux      | Windows                                       | macOS                                         |
| ---------------------------------------- | ---------- | --------------------------------------------- | --------------------------------------------- |
| Plattform-Streaming (WebCodecs / WebRTC) | Voll       | Voll                                          | Voll                                          |
| Gamepad-Unterstützung                    | Voll       | Bedingt                                       | Keiner                                        |
| Tastatur- und Mauseingabe                | Voll       | Beschränkt                                    | Voll                                          |
| Multi-Controller                         | Voll       | Beschränkt                                    | Keiner                                        |
| Audiowiedergabe                          | Voll       | Voll                                          | Voll                                          |
| Stabilitätsniveau                        | Produktion | Experimentell (von der Community unterstützt) | Experimentell (von der Community unterstützt) |

> **Notiz:**Nearcade ist darauf aufgebaut und getestet**Linux**. Windows und macOS sind experimentell und werden von der Community unterstützt, daher sind Pull-Requests für diese Plattformen willkommen.

## Installation und Dokumentation

Führen Sie das interaktive Installationsprogramm von Ihrem Terminal aus:

```bash
curl -fsSL https://raw.githubusercontent.com/TheRealFame/Nearcade/main/nearcade-installer.sh | bash
```

Wenn Sie die Windows-Eingabeaufforderung ohne Bash verwenden, verwenden Sie`curl.exe -fsSL https://raw.githubusercontent.com/TheRealFame/Nearcade/main/nearcade-installer.sh -o %TEMP%\nearcade-installer.cmd && %TEMP%\nearcade-installer.cmd`.

Sie können die kompilierte App auch direkt aus Releases herunterladen oder ausführen`cd bin/setup && sudo ./linux_setup.sh`manuell.

Wir bewahren alle technischen Einrichtungsanweisungen, Abhängigkeitslisten und API-Anleitungen in einem speziellen Dokumentationsverzeichnis auf. Dadurch bleibt die Hauptseite sauber. Sie können diese Dateien über das Host-Dashboard-Buchsymbol oder durch Klicken auf die unten stehenden Links lesen.

-   [Leitfaden „Erste Schritte“.](src/docs/GETTING_STARTED.md)
-   [Host-Nutzungshandbuch](src/docs/HOST_USAGE.md)
-   [API- und Setup-Anleitung](src/docs/API_AND_SETUP.md)
-   [VPS-Server-Setup](src/docs/VPS_SETUP.md)
-   [Erweiterte Logikdokumentation](src/docs/ADVANCED_LOGIC.md)
-   [Informationen zu Nearcade Arcade](src/docs/NEARCADE_ARCADE.md)

## Nearcade Arcade

Die Plattform umfasst optional ein öffentliches Lobbysystem. Gastgeber können ihre Sitzungen im Arcade-Raster auflisten, damit globale Spieler lokale Koop-Spiele entdecken und daran teilnehmen können. Sie können die öffentliche Lobby unter besichtigen<https://nearcade.cutefame.net>und nehmen Sie direkt über Ihren Browser an aktiven Sitzungen teil.

## Browser-Userscript (Identitätspersistenz)

Ihr Anzeigename und Ihre Chat-Farbe werden standardmäßig nur pro Site gespeichert. Das Identitätspersistenz-Benutzerskript wurde auf migriert[OpenRemotePlay](https://github.com/TheRealFame/OpenRemotePlay)Repository als universeller Identitätsmanager für jede Plattform, die das OpenRemotePlay-Protokoll verwendet.

Installieren Sie dieses universelle Benutzerskript mit[Tampermonkey](https://www.tampermonkey.net/)oder einen beliebigen Fork, und Ihre Identität wird Ihnen nahtlos über alle Nearcade-Sitzungen hinweg folgen – Cloudflare-Tunnel, Zrok, Localhost, überall.

[Installieren Sie OpenRemotePlay Identity Persist](https://github.com/TheRealFame/OpenRemotePlay/raw/main/openremoteplay-identity-persist.user.js)

## Öffnen Sie das Remote Play (ORP)-Protokoll

Die Peer-to-Peer-Verbindungsschicht von Nearcade ist die Grundlage dafür[Öffnen Sie Remote Play](https://github.com/TheRealFame/OpenRemotePlay), eine offene, MIT-lizenzierte Protokollspezifikation für Remote-Play-Interoperabilität zwischen unabhängig entwickelten Clients und Hosts. Das obige Identitätspersistenz-Benutzerskript läuft bereits heute auf dem ORP-Protokoll.

Die umfassendere v2-Spezifikation – serverlose Signalisierung, ein definiertes Verbindungsbudget von weniger als 2 Sekunden, NAT-Durchquerung nur über STUN mit einer erzwungenen Hole-Punch-Wiederholungsstufe und ein Vertrauensmodell, das auf dem Besitz einer PIN und nicht auf einem statischen gemeinsamen Geheimnis basiert – ist derzeit ein Entwurf, der noch nicht in den eigenen Verbindungscode von Nearcade übernommen wurde. Die vorhandene Signalisierung von Nearcade (Trystero über BitTorrent-Tracker, siehe[Erweiterte Logikdokumentation](src/docs/ADVANCED_LOGIC.md)) ist eine der beiden Signalisierungsstrategien, die in der v2-Spezifikation formalisiert werden; Die Nostr-Primär-Rennstrategie und der Rest von v2 wurden in diesem Repository noch nicht implementiert. Siehe die[ORP-Spezifikation](https://github.com/TheRealFame/OpenRemotePlay/blob/main/spec/ORP_SPEC.md)für das, was abgedeckt ist und was noch offen ist.

ORP ist nicht an die spezifische WebCodecs/WebRTC-Pipeline von Nearcade gebunden. Jedes Projekt kann die Verbindungs- und Signalisierungsschicht von ORP mit seiner eigenen Medienpipeline nutzen[ORP-Repository](https://github.com/TheRealFame/OpenRemotePlay#using-orp-with-your-own-pipeline)dokumentiert, wie, auch wenn eine Pull-Anfrage gegen das Protokoll selbst der richtige Weg für eine Pipeline ist, die etwas benötigt, das die aktuelle Spezifikation noch nicht bereitstellt.

Dieses Projekt nutzt große Sprachmodelle mit künstlicher Intelligenz zur Codegenerierung und Strukturplanung.
