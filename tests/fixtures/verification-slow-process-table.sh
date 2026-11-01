case " $* " in
  *" state= "*)
    if [ "$RESERBASE_TEST_PS_DELAY" != "global" ]; then
      sleep 1.5
    else
      case " $* " in *" -ax "*) sleep 1.5 ;; esac
    fi
    ;;
esac
exec /bin/ps "$@"
