# Architecture

## Delivery lifecycle

    client request
          |
          v
    API validates + stores delivery
          |
          v
    pending / retry_scheduled
          |
          v
    worker claims due rows transactionally
          |
          v
    processing -- 2xx --> succeeded
          |
          +-- failure --> retry_scheduled --> later attempt
                         |
                         +-- max attempts --> dead_letter

SQLite is configured with WAL journaling and the worker obtains an immediate
transaction before moving due rows to processing. That makes a delivery
unavailable to a competing local worker before the outbound request begins.

## Failure semantics

Each send attempt increments the attempt count. A response outside 200-299 or
an exception schedules a retry after 5, 10, 20, and subsequent capped seconds.
The final failed attempt becomes dead_letter, retaining its last error for
operators. Processing rows that outlive three request timeouts are returned to
the retry queue on a later worker pass.

## Trust boundaries

Endpoint registration blocks obvious loopback and RFC1918-style IPv4 targets,
plus localhost and .local domains. This is defense in depth, not a substitute
for egress policy: DNS rebinding and IPv6/network-specific ranges must be
controlled at the deployment network boundary.
