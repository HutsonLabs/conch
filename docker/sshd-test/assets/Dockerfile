# Release-asset fixture: a stand-in for github.com's release downloads, so the
# conch-server install path (curl, then wget, then local download + upload) can
# be exercised offline and made to fail on demand. See server.py for the URL
# layout and the fault switches; scripts/sshd-fixture.sh runs it.
FROM python:3.12-alpine
COPY server.py /srv/server.py
EXPOSE 8080
ENTRYPOINT ["python3", "-u", "/srv/server.py", "--root", "/srv/releases", "--port", "8080"]
