if [ "$RESERBASE_TEST_PS_DELAY" = "scoped-witness" ]; then
  case " $* " in
    *" -ax "*|*" eww -p "*) exit 1 ;;
  esac
fi
case " $* " in
  *" state= "*)
    if [ "$RESERBASE_TEST_PS_DELAY" != "global" ] &&
      [ "$RESERBASE_TEST_PS_DELAY" != "scoped-witness" ]; then
      sleep 1.5
    else
      case " $* " in *" -ax "*) sleep 1.5 ;; esac
    fi
    ;;
esac
exec /bin/ps "$@"
