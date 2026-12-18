#!/bin/sh
# Install the signaling debug TUI on the signaling server itself (run as root
# on the host, from a checkout/copy of tools/signaling-tui). Creates
# /opt/signaling-tui + venv (textual via get-pip bootstrap, since Debian's
# python3-venv lacks ensurepip here), the /usr/local/bin/signaling-tui
# launcher (token read from /opt/lanvoice-signaling/.env), and a local
# /etc/hosts entry so the TUI reaches the local Caddy directly.
set -eu
cd "$(dirname "$0")"
mkdir -p /opt/signaling-tui
cp signaling_tui.py requirements.txt README.md /opt/signaling-tui/
if ! grep -q "lanvoice.run.place" /etc/hosts; then
  echo "127.0.0.1 lanvoice.run.place" >> /etc/hosts
fi
rm -rf /opt/signaling-tui/venv
python3 -m venv --without-pip /opt/signaling-tui/venv
curl -sSf https://bootstrap.pypa.io/get-pip.py -o /tmp/get-pip.py
/opt/signaling-tui/venv/bin/python /tmp/get-pip.py -q
/opt/signaling-tui/venv/bin/pip install -q -r /opt/signaling-tui/requirements.txt
cat > /usr/local/bin/signaling-tui <<'EOF'
#!/bin/sh
export LANVOICE_SIGNALING_URL="${LANVOICE_SIGNALING_URL:-https://lanvoice.run.place}"
if [ -z "$LANVOICE_SIGNALING_TOKEN" ] && [ -f /opt/lanvoice-signaling/.env ]; then
  LANVOICE_SIGNALING_TOKEN=$(sed -n 's/^ADMIN_TOKEN=//p' /opt/lanvoice-signaling/.env | head -1 | tr -d '\r\n')
  export LANVOICE_SIGNALING_TOKEN
fi
exec /opt/signaling-tui/venv/bin/python /opt/signaling-tui/signaling_tui.py "$@"
EOF
chmod +x /usr/local/bin/signaling-tui
echo "installed: signaling-tui --once"
signaling-tui --once
