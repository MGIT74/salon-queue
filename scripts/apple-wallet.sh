#!/bin/sh
# Certificat Apple Wallet, sans Mac. À lancer sur un ordinateur ou un serveur de confiance, hors du dossier du site.
#   1)  sh apple-wallet.sh demande            -> crée cle-wallet.pem (SECRET) et demande.csr (à envoyer sur developer.apple.com)
#   2)  sh apple-wallet.sh final pass.cer     -> crée APPLE_WALLET_PEM.txt, la valeur à coller dans les réglages du serveur
set -e
umask 077
case "$1" in
  demande)
    [ ! -f cle-wallet.pem ] || { echo "cle-wallet.pem existe déjà : je ne l'écrase pas."; exit 1; }
    openssl genrsa -out cle-wallet.pem 2048 2>/dev/null
    openssl req -new -key cle-wallet.pem -out demande.csr -subj "/CN=Carte de fidelite/C=FR"
    echo "Envoyez demande.csr à Apple. Gardez cle-wallet.pem : ne l'envoyez à personne."
    ;;
  final)
    [ -f "$2" ] && [ -f cle-wallet.pem ] || { echo "Il faut le fichier .cer d'Apple et cle-wallet.pem dans ce dossier."; exit 1; }
    openssl x509 -inform DER -in "$2" -out pass-wallet.pem 2>/dev/null || openssl x509 -in "$2" -out pass-wallet.pem
    [ -f AppleWWDRCAG4.cer ] || curl -fsSO https://www.apple.com/certificateauthority/AppleWWDRCAG4.cer
    openssl x509 -inform DER -in AppleWWDRCAG4.cer -out wwdr.pem
    [ "$(openssl x509 -in pass-wallet.pem -noout -pubkey)" = "$(openssl pkey -in cle-wallet.pem -pubout)" ] || { echo "Ce certificat ne correspond pas à cle-wallet.pem."; exit 1; }
    cat pass-wallet.pem cle-wallet.pem wwdr.pem | base64 | tr -d '\n' > APPLE_WALLET_PEM.txt
    openssl x509 -in pass-wallet.pem -noout -subject -enddate
    echo "Prêt : copiez le contenu de APPLE_WALLET_PEM.txt dans le réglage APPLE_WALLET_PEM (secret)."
    ;;
  *) echo "Usage : sh apple-wallet.sh demande | final pass.cer"; exit 1 ;;
esac
