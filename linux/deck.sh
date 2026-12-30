#!/usr/bin/env bash
# Atajos para manejar el deck en Linux: ./linux/deck.sh start|stop|restart|status|log
case "${1:-status}" in
  start)   systemctl --user start tablet-deck ;;
  stop)    systemctl --user stop tablet-deck ;;
  restart) systemctl --user restart tablet-deck ;;
  status)  systemctl --user status tablet-deck --no-pager ;;
  log)     journalctl --user -u tablet-deck -f ;;
  *) echo "uso: $0 start|stop|restart|status|log"; exit 1 ;;
esac
