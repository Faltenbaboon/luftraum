# Handoff: Vivo Y72 5G Einrichtung & Betrieb (Luftraum)

Kompakte Schritt-für-Schritt-Checkliste für die spätere Einrichtung des dedizierten Zweit-Smartphones (**Vivo Y72 5G**, 2408×1080 IPS-LCD, USB-C, Funtouch OS) als temporäres Always-on-Schreibtisch-Display.

---

## 1. Deployed URLs (nach Deploy eintragen)
- **GitHub Repository (Public):** `https://github.com/Faltenbaboon/luftraum`
- **PWA Frontend (GitHub Pages):** `https://faltenbaboon.github.io/luftraum/`
- **Cloudflare Worker Proxy:** `https://luftraum-adsb-proxy.hmlethen.workers.dev`

---

## 2. Einmalige Vivo Y72 5G / Funtouch-OS-Einstellungen

1. **Funk & Stromverbrauch reduzieren (ohne SIM-Karte):**
   - **Flugmodus EIN**, danach **WLAN wieder EIN**.
   - Verhindert Mobilfunk-Suche (kühler, weniger Verbrauch, keine „Keine SIM“-Hinweise).
2. **Entwickleroptionen → „Aktiv lassen“ (*Stay awake*) = AUS:**
   - Im aktiven Betrieb hält die **Screen Wake Lock API** des Browsers das Display wach.
   - Im manuellen App-Standby gibt die App den Wake Lock frei, sodass das IPS-Backlight nach dem System-Timeout (empfohlen: **30 s** oder **1 Min**) physisch komplett abschaltet.
3. **Displaysperre & Smart Wake (bequemes Aufwecken ohne Seitentaste):**
   - *Einstellungen → Sicherheit → Displaysperre*: auf **„Keine“** setzen (nicht „Wischen“ – sonst landet man beim Aufwecken erst auf dem Sperrbildschirm).
   - *Einstellungen → Verknüpfungen & Bedienung → Smart Motion → Bildschirm ein-/ausschalten*: **Doppeltippen zum Aufwecken** aktivieren (falls im Funtouch-OS-Build vorhanden – besonders hilfreich in engen Ständern/Gehäusen).
4. **Vivo iManager & Chrome-Hintergrundschutz:**
   - Im **iManager** automatische Cache-/Datenbereinigung für **Chrome** deaktivieren, damit `localStorage` (Standort, Einheiten, Nachtfenster) nicht gelöscht wird.
   - In den Android-App-Infos für **Chrome** die Akku-Nutzung auf **Uneingeschränkt / Hohen Hintergrundstromverbrauch zulassen** stellen.
5. **App-Anheften (*Screen Pinning*) vorbereiten:**
   - *Einstellungen → Sicherheit → App anheften* (bzw. *Bildschirm fixieren*) **EIN**.
   - **„Vor dem Lösen nach PIN fragen“ AUS**, damit das Lösen am Schreibtisch direkt klappt.
6. **Störungsfreiheit & Helligkeit:**
   - **Auto-Rotate** einschalten (Manifest erzwingt Querformat in beide Richtungen je nach USB-C-Kabelseite).
   - **Nicht stören** aktivieren bzw. Benachrichtigungen unnötiger Apps stumm schalten.
   - **Systemhelligkeit** (oder Auto-Helligkeit) am Gerät passend für den Schreibtisch einstellen.
7. **Laden & Akku-Schutz:**
   - Querformat-Ladeständer mit seitlichem Platz für USB-C (gerades oder 90°-Winkelkabel).
   - Bevorzugt ein einfaches **5V/1A-Standardnetzteil** (deutlich geringere Wärme als ein Schnelllader) und bei häufigem Daueranschluss optional eine Zeitschaltuhr.

---

## 3. PWA installieren & App konfigurieren

1. Am Vivo in **Google Chrome** die GitHub-Pages-URL öffnen (`https://faltenbaboon.github.io/luftraum/`).
2. Drei-Punkte-Menü → **„App installieren“** / **„Zum Startbildschirm hinzufügen“** wählen.
3. Die installierte **Luftraum-App** öffnen → `3× schnell oben links` tippen öffnet das versteckte Setup-Menü:
   - **Standort** (Name, Lat/Lon, Suchradius) prüfen/anpassen.
   - **Einheiten** (Metrisch vs. Aviation) und **Nachtmodus-Zeitfenster** (`22:30`–`06:30`) festlegen und speichern.
   - **Proxy-Check:** Sollte bereits über `DEFAULT_PROD_PROXY_URL` vorbelegt sein (ansonsten unter *Erweitert* prüfbar).

---

## 4. Täglicher Betrieb („Temporäres Always-on-Display“)

- **Morgens absetzen:**
  1. Vivo quer auf den Ständer stellen & USB-C einstecken.
  2. Luftraum-PWA öffnen (startet im Fullscreen-Querformat ohne Status-/Navigationsleiste).
  3. *Recents* (App-Übersicht) öffnen → auf das App-Icon oben auf der Karte tippen → **Anheften / Pin**.
- **Soft-Off / Pause zwischendurch:**
  - Oben rechts auf das dezente **Power-Icon** tippen (Bestätigungsdialog) **oder** **1,1 s gedrückt halten** → schwarzer Standby-Screen, Polling stoppt, Wake Lock wird freigegeben (nach System-Timeout geht das IPS-Backlight physisch aus).
  - **1× Tippen** im Standby blendet Hinweis + Power-Icon kurz auf (~38 % Kontrast).
  - **5× Tippen** auf dem Screen (oder **1× auf das Power-Icon oben rechts**) weckt die App wieder auf und prüft automatisch auf PWA-Updates.
- **Abends beenden:**
  - Seitliche Power-Taste drücken (bzw. vom Strom nehmen); zum Verlassen der angehefteten App Pinning lösen (*Gestensteuerung:* von unten nach oben wischen & halten; *3-Tasten-Leiste:* Zurück + Übersicht gleichzeitig halten).
