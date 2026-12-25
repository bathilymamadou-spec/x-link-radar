<img src="extension/icons/icon128.png" width="96" alt="Icône de X Link Radar">

# X Link Radar

[Read in English](README.md)

Une extension de navigateur qui surveille X pour y repérer les pass Claude, les bêtas TestFlight, les événements Luma et les liens d'invitation. Dès que quelqu'un en poste un, elle vous prévient ou l'ouvre directement.

Je l'ai faite parce que les bons liens, comme les pass invités Claude Pro, partent en quelques secondes, et qu'on se lasse vite de rafraîchir X à la main. Elle tourne entièrement dans votre navigateur, sans clé API ni pistage. Elle existe en français et en anglais, selon la langue de votre navigateur.

<p align="center"><img src="docs/popup-fr.png" width="360" alt="Le popup : surveillance des pass Claude, avec un filtre et deux liens trouvés"></p>

## Installation

Elle n'est pas dans les boutiques d'extensions, mais vous pouvez l'installer d'ici, sur un ordinateur. Un clic suffit sur Firefox et Zen. Comptez deux minutes sur Chrome, Brave et Edge.

### Firefox et Zen (140+)

1. Cliquez sur **[Installer X Link Radar](https://github.com/bathilymamadou-spec/x-link-radar/releases/latest/download/x-link-radar-firefox.xpi)** depuis Firefox ou Zen.
2. Autorisez GitHub à installer le module quand le navigateur le demande, puis cliquez sur **Ajouter**.
3. Si le popup demande l'accès à X, cliquez sur **Autoriser l'accès**.

Le fichier est signé par Mozilla, donc l'extension reste installée quand vous fermez le navigateur. Si vous aviez chargé une ancienne version depuis `about:debugging`, retirez-la d'abord.

### Chrome, Brave et Edge (120+)

1. **[Téléchargez x-link-radar-chrome.zip](https://github.com/bathilymamadou-spec/x-link-radar/releases/latest/download/x-link-radar-chrome.zip)** et décompressez-le dans un dossier que vous garderez, car l'extension ne marche plus si vous le déplacez ou le supprimez.
2. Ouvrez `chrome://extensions` et activez le **mode développeur** (**Developer mode**).
3. Cliquez sur **Load unpacked** (« Charger l'extension non empaquetée ») et choisissez le dossier décompressé. Si Chrome dit que le fichier manifeste est introuvable, prenez le dossier qui contient directement `manifest.json`.

![La page des extensions en anglais, avec Developer mode activé et le bouton Load unpacked](docs/install.png)

### Mises à jour

Firefox et Zen la mettent à jour tout seuls. Pas Chrome, Brave et Edge : à chaque nouvelle version, téléchargez le ZIP, remplacez les fichiers dans le même dossier et cliquez sur la flèche de rechargement de l'extension.

## Utilisation

1. Connectez-vous à X dans le même navigateur.
2. Cliquez sur le gecko dans la barre d'outils, choisissez ce que vous cherchez, puis cliquez sur **Lancer la surveillance**.
3. L'extension ouvre un onglet X pour faire ses recherches. Laissez-le tranquille et reprenez ce que vous faisiez.

Les nouveaux liens apparaissent dans le popup et sur X, avec un son et une notification si vous le souhaitez. S'il ne vous en faut qu'un, activez **Mettre en pause après un lien ouvert** dans les paramètres.

Le gecko garde l'œil ouvert quand il surveille et le ferme le reste du temps. Sur X, vous verrez aussi cette barre :

<p align="center"><img src="docs/watching-fr.png" width="480" alt="La barre sur X : surveillance active, avec un nouveau lien à ouvrir"></p>

## Ce qu'elle peut chercher

| | Lien | Quand elle en trouve un |
| --- | --- | --- |
| **Pass Claude** *(par défaut)* | `claude.ai/referral/` | Elle l'ouvre. C'est un essai Claude Pro de 7 jours pour les nouveaux comptes, et Claude demande une carte bancaire. |
| **TestFlight** | `testflight.apple.com/join/` | Elle l'ouvre, car les bêtas iOS et macOS ferment une fois pleines. |
| **Événements Luma** | `lu.ma/` et `luma.com/` | Elle vous prévient seulement, pour que vous regardiez l'événement d'abord. |
| **Autre lien** | `example.com/invite/` | À vous de choisir. Collez le début du lien, sans le code à la fin. |

N'importe qui peut poster des liens comme `discord.gg/` : pour ceux-là, ajoutez un filtre et décochez **Ouvrir**. Les liens courts comme `bit.ly` ne marchent pas, car on ne peut pas savoir où ils mènent.

### Filtres

Cliquez sur **Ajouter un filtre** sous le lien pour écarter les posts qui ne vous intéressent pas. L'extension retient un filtre pour chaque lien.

| Tapez | Pour avoir les posts |
| --- | --- |
| `Paris, Montréal` | avec l'un ou l'autre |
| `iOS photo` | avec les deux mots |
| `"demo day"` | avec cette expression exacte |
| `-crypto` | sans ce mot |
| `from:@compte` | de ce compte |
| `lang:fr` | dans cette langue |

Pour combiner une liste avec autre chose, mettez-la entre parenthèses, comme `(Paris, Montréal) -crypto`. Les accents sont facultatifs : `Montreal` trouve aussi `Montréal`.

## En cas de problème

- **Elle a ignoré un lien que vous voyez sur X.** Le post était sans doute trop ancien. La limite est de 2 minutes pour les pass Claude, 10 pour TestFlight et une heure pour Luma. Vous pouvez la changer avec **Ignorer les posts de plus de** dans les paramètres.
- **Elle a trouvé des liens sans tous les ouvrir.** Elle en ouvre au plus 2 par minute et 20 par heure, et un seul par compte toutes les 10 minutes, pour qu'un spammeur ne puisse pas vous noyer sous les onglets.
- **Elle affiche « En attente de X ».** X limite la fréquence des recherches. L'extension attend, puis reprend toute seule.
- **Vous n'avez ni son ni notification.** Cliquez sur **Tester l'alerte** dans les paramètres et vérifiez que le mode Ne pas déranger est désactivé.

## Confidentialité

Vos paramètres et les liens trouvés restent sur votre ordinateur. X voit les recherches, filtre compris, comme si vous les aviez tapées vous-même. Les détails sont dans [PRIVACY.md](PRIVACY.md) (en anglais).

## Pour les développeurs

C'est du JavaScript simple, sans dépendance ni étape de build. Pour la lancer depuis les sources sur Chrome, chargez le dossier `extension`. Sur Firefox, lancez `npm run pack` et chargez `dist/x-link-radar-firefox.zip` depuis `about:debugging`.

```bash
npm run check       # syntaxe
npm test            # tests unitaires
npm run pack:check  # vérifie les manifestes et les langues
npm run pack        # crée les ZIP Chrome et Firefox dans dist/
```

Chrome utilise `manifest.json` et Firefox `manifest.firefox.json` : modifiez les deux ensemble. Les textes sont dans `extension/_locales`. Pour ajouter une langue, copiez le dossier `en`, donnez-lui le code de la langue (`es`, par exemple) et traduisez chaque `message`.

Licence [MIT](LICENSE). Projet non affilié à X, Anthropic, Apple, Luma ou Discord.
