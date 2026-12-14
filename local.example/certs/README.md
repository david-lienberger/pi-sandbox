# Custom CA certificates

Place PEM-encoded root/intermediate CA files with a `.crt` extension in `local/certs/`:

```sh
cp ~/company-root-ca.crt local/certs/
./setup.sh
```

`setup.sh` installs them into the image's system trust store (`update-ca-certificates`)
and `NODE_EXTRA_CA_CERTS` is configured to use `/etc/ssl/certs/ca-certificates.crt`.
