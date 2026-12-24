# A single gthread worker owns all Hearts tables, locks, and timers.
worker_class = "gthread"
workers = 1
threads = 20
bind = "0.0.0.0:5001"
graceful_timeout = 10
accesslog = "-"
errorlog = "-"
access_log_format = "%(h)s %(m)s %(U)s %(s)s %(L)s"
