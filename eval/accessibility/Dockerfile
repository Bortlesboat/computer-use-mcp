# The desktop from e2e/ with accessibility turned on, for the `elements` shape. Build that one first.
FROM computer-use-mcp-desktop
USER root
RUN apt-get update \
	&& apt-get install -y --no-install-recommends at-spi2-core dbus python3-gi gir1.2-atspi-2.0 \
	&& rm -rf /var/lib/apt/lists/*
COPY elements.py /desktop/
USER node
ENV DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/dbus.sock GNOME_ACCESSIBILITY=1 NO_AT_BRIDGE=0
CMD ["bash", "-c", "dbus-daemon --session --address=$DBUS_SESSION_BUS_ADDRESS --fork && exec bash /desktop/start.sh"]
