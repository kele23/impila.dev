FROM node:24-bookworm-slim

# Console tooling: bash-completion powers Tab completion in the web terminal
# (see docker/console.bashrc); keep it in sync with the MainTerminal work.
RUN apt update && apt install --yes --no-install-recommends \
    curl \
    ca-certificates \
    gnupg \
    unzip \
    dumb-init \
    bash-completion \
    && install -m 0755 -d /etc/apt/keyrings \
    && curl -fsSL https://download.docker.com/linux/debian/gpg | gpg --dearmor -o /etc/apt/keyrings/docker.gpg \
    && chmod a+r /etc/apt/keyrings/docker.gpg \
    && echo \
         "deb [arch="$(dpkg --print-architecture)" signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/debian \
         "$(. /etc/os-release && echo "$VERSION_CODENAME")" stable" | \
         tee /etc/apt/sources.list.d/docker.list > /dev/null \
    && apt update \
    && apt --yes --no-install-recommends install \
         docker-ce-cli \
         docker-compose-plugin \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g tsx@4 pnpm@11.28.5

# Enable the Dockge console defaults in every interactive bash
COPY docker/console.bashrc /etc/dockge-console.bashrc
RUN printf '\n# Added by dockge Base image: see /etc/dockge-console.bashrc\nif [ -f /etc/dockge-console.bashrc ]; then\n    . /etc/dockge-console.bashrc\nfi\n' >> /etc/bash.bashrc
