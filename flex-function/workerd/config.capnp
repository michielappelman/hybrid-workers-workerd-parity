using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = .flexFunction),
    (name = "origin", external = (
      address = "application.default.svc.cluster.local:8080",
      http = ()
    )),
  ],

  sockets = [
    (
      name = "http",
      address = "*:8080",
      http = (),
      service = "main"
    )
  ]
);

const flexFunction :Workerd.Worker = (
  modules = [
    (name = "worker.js", esModule = embed "worker.js")
  ],
  compatibilityDate = "2025-01-01",
  bindings = [
    (name = "EXECUTION_ENV", text = "onprem-workerd"),
    (name = "ORIGIN", service = "origin"),
  ]
);
