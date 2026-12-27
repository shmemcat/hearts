import os

# A single gthread worker owns all Hearts tables, locks, and timers.
# Keep threads well above HEARTS_MAX_SOCKET_CONNECTIONS (default 96) so at
# least 32 threads remain available for HTTP APIs, /health, /ready, and /_internal/.
worker_class = "gthread"
workers = 1
threads = int(os.environ.get("GUNICORN_THREADS", "128"))
bind = "0.0.0.0:5001"
graceful_timeout = 10
accesslog = "-"
errorlog = "-"
access_log_format = "%(h)s %(m)s %(U)s %(s)s %(L)s"
