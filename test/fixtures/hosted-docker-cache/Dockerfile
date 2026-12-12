FROM busybox:1.37.0 AS base
RUN printf '%s\n' pba-dependency-fixture > /pba-dependency

FROM base AS production
RUN test "$(cat /pba-dependency)" = pba-dependency-fixture && echo pba-production-built

FROM base AS sidecar
RUN test "$(cat /pba-dependency)" = pba-dependency-fixture && echo pba-sidecar-built

FROM base AS ci-verification
RUN test "$(cat /pba-dependency)" = pba-dependency-fixture && echo pba-fresh-verification-executed
