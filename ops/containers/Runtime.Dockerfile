ARG BASE_IMAGE=node@sha256:2c87ef9bd3c6a3bd4b472b4bec2ce9d16354b0c574f736c476489d09f560a203
# The image exporter must also rewrite layer timestamps to this epoch.
ARG SOURCE_DATE_EPOCH=0
FROM ${BASE_IMAGE}

LABEL org.pqe.project="progressive-query-engine" \
      org.pqe.distribution="private" \
      org.pqe.publication="not-performed"

WORKDIR /opt/pqe
ENV NODE_ENV=production
COPY --chown=1000:1000 runtime/ ./
USER 1000:1000
STOPSIGNAL SIGTERM
ENTRYPOINT ["node", "entrypoint.mjs"]
CMD ["/run/pqe/config.json"]
