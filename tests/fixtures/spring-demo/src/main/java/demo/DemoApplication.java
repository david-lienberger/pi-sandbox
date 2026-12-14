package demo;

import java.util.List;
import java.util.Map;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
@RestController
public class DemoApplication {
  private final JdbcClient jdbc;

  DemoApplication(JdbcClient jdbc) { this.jdbc = jdbc; }

  @GetMapping("/api/items")
  List<Map<String, Object>> items() {
    return jdbc.sql("select id, name from items order by id").query().listOfRows();
  }

  public static void main(String[] args) { SpringApplication.run(DemoApplication.class, args); }
}
