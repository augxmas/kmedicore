#!/bin/sh
set -eu
domain=mods.kmedicore.kr
addresses=$(getent ahostsv4 "$domain" | awk '{print $1}' | sort -u)
if [ "$addresses" != '133.186.218.233' ]; then
    echo "Waiting for DNS A record $domain -> 133.186.218.233" >&2
    exit 1
fi
curl --max-time 15 -fsS https://acme-v02.api.letsencrypt.org/directory >/dev/null
sudo nginx -t
sudo certbot --nginx --redirect --cert-name "$domain" -d "$domain"
sudo nginx -t
curl --max-time 15 -fsS --resolve "$domain:443:127.0.0.1" "https://$domain/" | grep -F '<title>MODS CLINIC'
