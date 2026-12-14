package demo;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.simple.JdbcClient;

/** Runs against a real Postgres (the sandbox sidecar) with Flyway migrations applied. */
@SpringBootTest
class ItemsTest {
  @Autowired JdbcClient jdbc;

  @Test
  void migrationSeedsItems() {
    assertThat(jdbc.sql("select count(*) from items").query(Integer.class).single()).isEqualTo(2);
  }
}
