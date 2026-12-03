# env { name = "COMMENTED" value = "no" }
resource "aws_lambda_function" "thumbnailer" {
  function_name = "thumbnailer"

  environment {
    variables = {
      IMAGES_URL = "https://images.example.com"
      TABLE_NAME = aws_dynamodb_table.t.name
      STAGE      = var.stage
      API_KEY    = "abc"
      "QUOTED_URL" = "https://quoted.example.com:8443"
      INTERPOLATED = "${var.base}/x"
    }
  }
}

resource "kubernetes_deployment" "checkout" {
  spec {
    template {
      spec {
        container {
          name = "checkout"
          env {
            name  = "CART_URL"
            value = "http://cart:3000"
          }
          env {
            name = "REGION"
            value_from {
              config_map_key_ref {
                name = "x"
                key  = "region"
              }
            }
          }
        }
      }
    }
  }
}

resource "aws_ecs_task_definition" "web" {
  family = "web"
  container_definitions = jsonencode([{
    name = "web"
    environment = [
      { name = "BILLING_URL", value = "https://billing.internal:8443" },
      { name = "SECRET_NAME", value = var.secret }
    ]
  }])
}

resource "docker_container" "local" {
  name = "local"
  env  = ["REDIS_URL=redis://cache:6379", "MODE=dev"]
}

resource "aws_s3_bucket" "logs" {
  bucket = "logs"
  tags = { Name = "logs" }
}
