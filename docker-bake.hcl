group "default" {
  targets = ["duavia-js"]
}

target "engine" {
  context = "core"
  dockerfile = "deploy/Dockerfile"
  target = "engine"
}

target "duavia-js" {
  context = "."
  contexts = { engine = "target:engine" }
  tags = ["duavia-js:local"]
  output = ["type=docker"]
}
